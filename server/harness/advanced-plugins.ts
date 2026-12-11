import { createHash, randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { GoogleGenAI, Type } from '@google/genai';
import * as esbuild from 'esbuild';
import type { SessionState, WorkspaceCheckpoint, WorkspaceFile } from '../../shared/types.ts';
import type { CordisPlugin } from '../cordis/kernel.ts';
import { getGlobalMemory } from './session-store.ts';
import type { HarnessCallbacks, SystemPromptService, ToolsRegistryService } from './plugins.ts';

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '');
}

function detectLanguage(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return 'tsx';
  if (lower.endsWith('.ts')) return 'typescript';
  if (lower.endsWith('.jsx')) return 'jsx';
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) return 'javascript';
  if (lower.endsWith('.html')) return 'html';
  if (lower.endsWith('.css')) return 'css';
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.md')) return 'markdown';
  if (lower.endsWith('.yml') || lower.endsWith('.yaml')) return 'yaml';
  if (lower.endsWith('.csv')) return 'csv';
  return 'text';
}

function getGenAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in environment secrets.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function isSafePublicUrl(urlStr: string): { ok: true; url: URL } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { ok: false, error: 'Invalid URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only http and https URLs are allowed' };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.')
  ) {
    return { ok: false, error: 'Local or private network addresses are blocked' };
  }
  return { ok: true, url: parsed };
}

function extractGroundingSources(response: unknown): Array<{ title: string; url: string }> {
  const r = response as {
    candidates?: Array<{
      groundingMetadata?: {
        groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
      };
    }>;
  };
  const chunks = r.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
  const seen = new Set<string>();
  const sources: Array<{ title: string; url: string }> = [];
  for (const chunk of chunks) {
    const uri = chunk.web?.uri;
    if (uri && !seen.has(uri)) {
      seen.add(uri);
      sources.push({ title: chunk.web?.title || uri, url: uri });
    }
  }
  return sources;
}

export const partialEditPlugin: CordisPlugin<{ session: SessionState; callbacks: HarnessCallbacks }> = {
  id: 'fs/partial-edit',
  name: 'Precision Partial File Editor',
  packageName: '@cortex/fs-partial-edit',
  category: 'tools',
  description:
    'Provides targeted line-range patching, atomic multi-hunk editing, positional insertion, renaming, and workspace checkpoints.',
  inject: ['tools', 'systemPrompt'],
  apply(ctx, { session, callbacks }) {
    const tools = ctx.require<ToolsRegistryService>('tools');
    const systemPrompt = ctx.require<SystemPromptService>('systemPrompt');

    systemPrompt.addSection({
      id: 'partial-edit-guidance',
      title: 'Precision File Editing',
      pluginId: 'fs/partial-edit',
      order: 32,
      render: () =>
        'Prefer `patch_file_lines`, `multi_edit_file`, `insert_in_file`, or `edit_file` over `write_file` when modifying existing files so unchanged code is preserved cleanly.',
    });

    tools.register(ctx, {
      name: 'patch_file_lines',
      category: 'editing',
      isWrite: true,
      description:
        'Replace or delete a specific 1-indexed line range [startLine, endLine] in an existing file without rewriting the entire file.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, description: 'Workspace-relative file path.' },
          startLine: { type: Type.INTEGER, description: '1-indexed first line to replace.' },
          endLine: { type: Type.INTEGER, description: '1-indexed last line to replace (inclusive).' },
          newContent: {
            type: Type.STRING,
            description: 'Replacement text for those lines. Pass empty string to delete the line range.',
          },
        },
        required: ['path', 'startLine', 'endLine', 'newContent'],
      },
      async execute(args) {
        const path = normalizePath(String(args.path ?? ''));
        const file = session.files[path];
        if (!file) return JSON.stringify({ error: `File not found: ${path}` });
        const lines = file.content.split('\n');
        const start = Math.max(1, Number(args.startLine));
        const end = Math.min(lines.length, Number(args.endLine));
        if (start > end || start > lines.length) {
          return JSON.stringify({ error: `Invalid line range [${start}, ${end}] for ${lines.length}-line file.` });
        }
        const newContent = String(args.newContent ?? '');
        const replacementLines = newContent === '' ? [] : newContent.split('\n');
        lines.splice(start - 1, end - start + 1, ...replacementLines);
        file.content = lines.join('\n');
        file.updatedAt = Date.now();
        callbacks.onWorkspaceChange({ ...session.files }, [...(session.checkpoints ?? [])]);
        return JSON.stringify({
          ok: true,
          path,
          replacedLines: `${start}-${end}`,
          newLineCount: lines.length,
        });
      },
    });

    tools.register(ctx, {
      name: 'multi_edit_file',
      category: 'editing',
      isWrite: true,
      description:
        'Apply multiple non-adjacent search-and-replace hunks to a single file atomically. Rolls back cleanly if any hunk fails to match.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, description: 'Workspace-relative file path.' },
          edits: {
            type: Type.ARRAY,
            description: 'Ordered list of exact text replacements.',
            items: {
              type: Type.OBJECT,
              properties: {
                oldText: { type: Type.STRING },
                newText: { type: Type.STRING },
              },
              required: ['oldText', 'newText'],
            },
          },
        },
        required: ['path', 'edits'],
      },
      async execute(args) {
        const path = normalizePath(String(args.path ?? ''));
        const file = session.files[path];
        if (!file) return JSON.stringify({ error: `File not found: ${path}` });
        const edits = Array.isArray(args.edits) ? args.edits : [];
        if (edits.length === 0) return JSON.stringify({ error: 'At least one edit hunk is required.' });

        let working = file.content;
        for (let i = 0; i < edits.length; i++) {
          const hunk = edits[i] as { oldText?: unknown; newText?: unknown };
          const oldText = String(hunk.oldText ?? '');
          const newText = String(hunk.newText ?? '');
          if (!working.includes(oldText)) {
            return JSON.stringify({ error: `Hunk #${i + 1} target text not found in ${path}; rolled back.` });
          }
          working = working.replace(oldText, newText);
        }

        file.content = working;
        file.updatedAt = Date.now();
        callbacks.onWorkspaceChange({ ...session.files }, [...(session.checkpoints ?? [])]);
        return JSON.stringify({ ok: true, path, appliedHunks: edits.length, bytes: working.length });
      },
    });

    tools.register(ctx, {
      name: 'insert_in_file',
      category: 'editing',
      isWrite: true,
      description:
        'Insert new content at a specific line number, before/after an anchor snippet, or at the top/bottom of a file.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, description: 'Workspace-relative file path.' },
          content: { type: Type.STRING, description: 'Text to insert.' },
          position: {
            type: Type.STRING,
            description: '"line" | "before" | "after" | "start" | "end". Defaults to "end".',
          },
          lineNumber: { type: Type.INTEGER, description: '1-indexed line number when position="line".' },
          anchor: { type: Type.STRING, description: 'Exact anchor text when position="before" or "after".' },
        },
        required: ['path', 'content'],
      },
      async execute(args) {
        const path = normalizePath(String(args.path ?? ''));
        const file = session.files[path];
        if (!file) return JSON.stringify({ error: `File not found: ${path}` });
        const content = String(args.content ?? '');
        const position = String(args.position ?? 'end');

        if (position === 'start') {
          file.content = `${content}\n${file.content}`;
        } else if (position === 'end') {
          file.content = file.content.endsWith('\n') ? `${file.content}${content}` : `${file.content}\n${content}`;
        } else if (position === 'line') {
          const lines = file.content.split('\n');
          const idx = Math.max(0, Math.min(lines.length, Number(args.lineNumber ?? 1) - 1));
          lines.splice(idx, 0, ...content.split('\n'));
          file.content = lines.join('\n');
        } else if (position === 'before' || position === 'after') {
          const anchor = String(args.anchor ?? '');
          const pos = file.content.indexOf(anchor);
          if (pos === -1 || !anchor) {
            return JSON.stringify({ error: `Anchor not found in ${path}` });
          }
          const insertAt = position === 'before' ? pos : pos + anchor.length;
          file.content = `${file.content.slice(0, insertAt)}${content}${file.content.slice(insertAt)}`;
        } else {
          return JSON.stringify({ error: `Unsupported position: ${position}` });
        }

        file.updatedAt = Date.now();
        callbacks.onWorkspaceChange({ ...session.files }, [...(session.checkpoints ?? [])]);
        return JSON.stringify({ ok: true, path, position, bytes: file.content.length });
      },
    });

    tools.register(ctx, {
      name: 'rename_move_file',
      category: 'editing',
      isWrite: true,
      description: 'Rename or move a workspace file to a new path.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          fromPath: { type: Type.STRING, description: 'Existing workspace file path.' },
          toPath: { type: Type.STRING, description: 'Destination workspace file path.' },
        },
        required: ['fromPath', 'toPath'],
      },
      async execute(args) {
        const fromPath = normalizePath(String(args.fromPath ?? ''));
        const toPath = normalizePath(String(args.toPath ?? ''));
        const file = session.files[fromPath];
        if (!file) return JSON.stringify({ error: `Source file not found: ${fromPath}` });
        if (!toPath) return JSON.stringify({ error: 'Invalid destination path' });
        session.files[toPath] = {
          path: toPath,
          content: file.content,
          language: detectLanguage(toPath),
          updatedAt: Date.now(),
        };
        if (fromPath !== toPath) delete session.files[fromPath];
        callbacks.onWorkspaceChange({ ...session.files }, [...(session.checkpoints ?? [])]);
        return JSON.stringify({ ok: true, fromPath, toPath });
      },
    });

    tools.register(ctx, {
      name: 'checkpoint_create',
      category: 'filesystem',
      isWrite: true,
      description: 'Save a named snapshot checkpoint of all current workspace files so changes can be restored later.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Short checkpoint label.' },
          description: { type: Type.STRING, description: 'Optional description of workspace state.' },
        },
        required: ['name'],
      },
      async execute(args) {
        const clonedFiles: Record<string, WorkspaceFile> = {};
        for (const [k, v] of Object.entries(session.files)) {
          clonedFiles[k] = { ...v };
        }
        const cp: WorkspaceCheckpoint = {
          id: `cp_${randomUUID().slice(0, 8)}`,
          name: String(args.name ?? 'Checkpoint'),
          description: String(args.description ?? ''),
          fileCount: Object.keys(clonedFiles).length,
          files: clonedFiles,
          createdAt: Date.now(),
        };
        session.checkpoints = [cp, ...(session.checkpoints ?? [])].slice(0, 20);
        callbacks.onWorkspaceChange({ ...session.files }, [...session.checkpoints]);
        return JSON.stringify({ ok: true, id: cp.id, name: cp.name, fileCount: cp.fileCount });
      },
    });

    tools.register(ctx, {
      name: 'checkpoint_restore',
      category: 'filesystem',
      isWrite: true,
      description: 'Restore workspace files to a previously saved checkpoint by id or name.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          checkpoint: { type: Type.STRING, description: 'Checkpoint ID or exact name.' },
        },
        required: ['checkpoint'],
      },
      async execute(args) {
        const target = String(args.checkpoint ?? '').trim();
        const found = (session.checkpoints ?? []).find((c) => c.id === target || c.name === target);
        if (!found) {
          return JSON.stringify({ error: `Checkpoint not found: ${target}` });
        }
        const restored: Record<string, WorkspaceFile> = {};
        for (const [k, v] of Object.entries(found.files)) {
          restored[k] = { ...v };
        }
        session.files = restored;
        callbacks.onWorkspaceChange({ ...session.files }, [...(session.checkpoints ?? [])]);
        return JSON.stringify({ ok: true, restoredId: found.id, name: found.name, fileCount: found.fileCount });
      },
    });

    tools.register(ctx, {
      name: 'workspace_archive',
      category: 'filesystem',
      isWrite: false,
      description: 'Produce a deterministic JSON manifest of all workspace files with SHA-256 checksums and byte counts.',
      parameters: {
        type: Type.OBJECT,
        properties: {},
      },
      async execute() {
        const entries = Object.values(session.files)
          .sort((a, b) => a.path.localeCompare(b.path))
          .map((f) => ({
            path: f.path,
            language: f.language,
            bytes: Buffer.byteLength(f.content, 'utf8'),
            sha256: createHash('sha256').update(f.content).digest('hex').slice(0, 16),
          }));
        return JSON.stringify({ fileCount: entries.length, entries }, null, 2);
      },
    });
  },
};

export const codeIntelligencePlugin: CordisPlugin<{ session: SessionState }> = {
  id: 'code/intelligence',
  name: 'Code Intelligence & Bundler Diagnostics',
  packageName: '@cortex/code-intel',
  category: 'tools',
  description: 'Provides unified diffing, symbol extraction, workspace reference search, esbuild validation, and JSON formatting.',
  inject: ['tools'],
  apply(ctx, { session }) {
    const tools = ctx.require<ToolsRegistryService>('tools');

    tools.register(ctx, {
      name: 'file_diff',
      category: 'code',
      isWrite: false,
      description: 'Compare two workspace files or compare a file against proposed text and return a line-by-line diff.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          sourcePath: { type: Type.STRING, description: 'Primary workspace file path.' },
          targetPath: { type: Type.STRING, description: 'Optional second workspace file path.' },
          proposedContent: { type: Type.STRING, description: 'Optional proposed content to diff against sourcePath.' },
        },
        required: ['sourcePath'],
      },
      async execute(args) {
        const srcPath = normalizePath(String(args.sourcePath ?? ''));
        const srcFile = session.files[srcPath];
        if (!srcFile) return JSON.stringify({ error: `File not found: ${srcPath}` });

        const targetText = args.targetPath
          ? session.files[normalizePath(String(args.targetPath))]?.content
          : args.proposedContent !== undefined
            ? String(args.proposedContent)
            : undefined;
        if (targetText === undefined) {
          return JSON.stringify({ error: 'Provide either targetPath or proposedContent.' });
        }

        const a = srcFile.content.split('\n');
        const b = targetText.split('\n');
        const max = Math.max(a.length, b.length);
        const hunks: string[] = [];
        for (let i = 0; i < max; i++) {
          const la = a[i];
          const lb = b[i];
          if (la !== lb) {
            if (la !== undefined) hunks.push(`- ${i + 1}: ${la}`);
            if (lb !== undefined) hunks.push(`+ ${i + 1}: ${lb}`);
          }
        }
        return JSON.stringify({
          sourcePath: srcPath,
          changedLines: hunks.length,
          diff: hunks.slice(0, 120).join('\n') || 'No differences.',
        });
      },
    });

    tools.register(ctx, {
      name: 'extract_symbols',
      category: 'code',
      isWrite: false,
      description: 'Extract functions, classes, types, exports, Markdown headings, or HTML element IDs with line numbers.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, description: 'Workspace-relative file path.' },
        },
        required: ['path'],
      },
      async execute(args) {
        const path = normalizePath(String(args.path ?? ''));
        const file = session.files[path];
        if (!file) return JSON.stringify({ error: `File not found: ${path}` });

        const symbols: Array<{ kind: string; name: string; line: number }> = [];
        const lines = file.content.split('\n');
        lines.forEach((line, idx) => {
          const ln = idx + 1;
          const fnMatch = line.match(/(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)/);
          if (fnMatch) symbols.push({ kind: 'function', name: fnMatch[1], line: ln });

          const constFnMatch = line.match(/(?:export\s+)?const\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s+)?(?:\(|[A-Za-z0-9_]+\s*=>)/);
          if (constFnMatch) symbols.push({ kind: 'function', name: constFnMatch[1], line: ln });

          const classMatch = line.match(/(?:export\s+)?class\s+([A-Za-z0-9_$]+)/);
          if (classMatch) symbols.push({ kind: 'class', name: classMatch[1], line: ln });

          const typeMatch = line.match(/(?:export\s+)?(?:interface|type)\s+([A-Za-z0-9_$]+)/);
          if (typeMatch) symbols.push({ kind: 'type', name: typeMatch[1], line: ln });

          const mdMatch = line.match(/^(#{1,4})\s+(.+)/);
          if (mdMatch && path.endsWith('.md')) {
            symbols.push({ kind: `h${mdMatch[1].length}`, name: mdMatch[2].trim(), line: ln });
          }

          const idMatch = line.match(/id=["']([^"']+)["']/);
          if (idMatch && path.endsWith('.html')) {
            symbols.push({ kind: 'html-id', name: idMatch[1], line: ln });
          }
        });

        return JSON.stringify({ path, count: symbols.length, symbols }, null, 2);
      },
    });

    tools.register(ctx, {
      name: 'find_references',
      category: 'code',
      isWrite: false,
      description: 'Find all exact identifier/symbol occurrences across every file in the workspace.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          symbol: { type: Type.STRING, description: 'Identifier or symbol name to locate.' },
        },
        required: ['symbol'],
      },
      async execute(args) {
        const symbol = String(args.symbol ?? '').trim();
        if (!symbol) return JSON.stringify({ error: 'Symbol is required' });
        const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regex = new RegExp(`\\b${escaped}\\b`, 'g');
        const refs: Array<{ path: string; line: number; snippet: string }> = [];
        for (const file of Object.values(session.files)) {
          file.content.split('\n').forEach((line, idx) => {
            if (regex.test(line)) {
              refs.push({ path: file.path, line: idx + 1, snippet: line.trim().slice(0, 140) });
            }
          });
        }
        return JSON.stringify({ symbol, count: refs.length, references: refs.slice(0, 50) }, null, 2);
      },
    });

    tools.register(ctx, {
      name: 'bundle_check',
      category: 'code',
      isWrite: false,
      description: 'Validate JS, TS, JSX, TSX, and CSS syntax across workspace files using esbuild and report diagnostics.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, description: 'Optional single file path; omit to check all code files.' },
        },
      },
      async execute(args) {
        const target = args.path ? normalizePath(String(args.path)) : null;
        const files = Object.values(session.files).filter((f) => {
          if (target && f.path !== target) return false;
          return /\.(js|mjs|ts|jsx|tsx|css)$/i.test(f.path);
        });

        const diagnostics: Array<{ path: string; ok: boolean; error?: string }> = [];
        for (const file of files) {
          const loader = file.path.endsWith('.tsx')
            ? 'tsx'
            : file.path.endsWith('.ts')
              ? 'ts'
              : file.path.endsWith('.jsx')
                ? 'jsx'
                : file.path.endsWith('.css')
                  ? 'css'
                  : 'js';
          try {
            await esbuild.transform(file.content, { loader, format: 'esm', target: 'es2022' });
            diagnostics.push({ path: file.path, ok: true });
          } catch (err) {
            diagnostics.push({
              path: file.path,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return JSON.stringify(
          {
            checked: diagnostics.length,
            allValid: diagnostics.every((d) => d.ok),
            diagnostics,
          },
          null,
          2,
        );
      },
    });

    tools.register(ctx, {
      name: 'format_json',
      category: 'code',
      isWrite: false,
      description: 'Validate and pretty-print a workspace JSON file or query a nested property via dot path.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, description: 'Workspace JSON file path.' },
          queryPath: { type: Type.STRING, description: 'Optional dot-separated key path (e.g., "scripts.build").' },
        },
        required: ['path'],
      },
      async execute(args) {
        const path = normalizePath(String(args.path ?? ''));
        const file = session.files[path];
        if (!file) return JSON.stringify({ error: `File not found: ${path}` });
        try {
          const parsed = JSON.parse(file.content) as unknown;
          if (args.queryPath) {
            const parts = String(args.queryPath).split('.').filter(Boolean);
            let cur: unknown = parsed;
            for (const part of parts) {
              if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) {
                cur = (cur as Record<string, unknown>)[part];
              } else {
                cur = undefined;
                break;
              }
            }
            return JSON.stringify({ path, queryPath: args.queryPath, value: cur ?? null }, null, 2);
          }
          return JSON.stringify({ ok: true, formatted: JSON.stringify(parsed, null, 2) });
        } catch (err) {
          return JSON.stringify({ ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' });
        }
      },
    });
  },
};

async function fallbackPublicWebSearch(
  query: string,
): Promise<{ answer: string; sources: Array<{ title: string; url: string }> }> {
  const sources: Array<{ title: string; url: string }> = [];
  const snippets: string[] = [];

  try {
    const wikiUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
      query,
    )}&srlimit=4&format=json&utf8=1`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(wikiUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Cortex-Harness-Search/1.0' },
    });
    clearTimeout(timer);
    if (res.ok) {
      const data = (await res.json()) as {
        query?: { search?: Array<{ title?: string; snippet?: string; pageid?: number }> };
      };
      for (const item of data.query?.search ?? []) {
        if (!item.title) continue;
        const cleanSnippet = String(item.snippet ?? '')
          .replace(/<[^>]+>/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        const url = `https://en.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, '_'))}`;
        sources.push({ title: item.title, url });
        if (cleanSnippet) {
          snippets.push(`- ${item.title}: ${cleanSnippet}`);
        }
      }
    }
  } catch {
    // Ignore fallback fetch errors
  }

  try {
    const ai = getGenAiClient();
    const synth = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: [
        `Answer the query concisely using these live public search snippets when relevant.`,
        `Query: ${query}`,
        snippets.length > 0 ? `Search Snippets:\n${snippets.join('\n')}` : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
    });
    return {
      answer: (synth.text ?? '').trim() || snippets.join('\n'),
      sources,
    };
  } catch {
    return {
      answer: snippets.join('\n') || `No search results returned for "${query}".`,
      sources,
    };
  }
}

export const webResearchPlugin: CordisPlugin<{ session: SessionState; deeperResearch?: boolean }> = {
  id: 'web/research',
  name: 'Google Search & Research Grounding',
  packageName: '@cortex/research',
  category: 'tools',
  description:
    'Provides live `google_search`, `url_context`, `research_context`, and `http_request` tools powered by Gemini grounding.',
  inject: ['tools', 'systemPrompt'],
  apply(ctx, { session, deeperResearch }) {
    const tools = ctx.require<ToolsRegistryService>('tools');
    const systemPrompt = ctx.require<SystemPromptService>('systemPrompt');

    systemPrompt.addSection({
      id: 'research-guidance',
      title: 'Web Search & Context Research',
      pluginId: 'web/research',
      order: 28,
      render: () =>
        deeperResearch
          ? 'You have `google_search`, `url_context`, `research_context`, and `context_inspect`. Use `google_search` for current web facts, `url_context` to read specific URLs, and `research_context` to synthesize web + workspace research with verified citations.'
          : 'Use `google_search` for live web queries with citations, `url_context` to analyze URLs, and `research_context` for combined topic + workspace synthesis.',
    });

    tools.register(ctx, {
      name: 'google_search',
      category: 'research',
      isWrite: false,
      description: 'Search the live web using Google Search grounding and return synthesized findings with source URLs.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          query: { type: Type.STRING, description: 'Search query or question.' },
        },
        required: ['query'],
      },
      async execute(args) {
        const query = String(args.query ?? '').trim();
        if (!query) return JSON.stringify({ error: 'Search query is required' });
        try {
          const ai = getGenAiClient();
          const response = await ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: query,
            config: {
              tools: [{ googleSearch: {} }],
            },
          });
          const sources = extractGroundingSources(response);
          return JSON.stringify(
            {
              query,
              provider: 'gemini-google-search',
              answer: (response.text ?? '').trim(),
              sources,
            },
            null,
            2,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('quota')) {
            const fallback = await fallbackPublicWebSearch(query);
            return JSON.stringify(
              {
                query,
                provider: 'public-web-fallback',
                answer: fallback.answer,
                sources: fallback.sources,
              },
              null,
              2,
            );
          }
          return JSON.stringify({ error: msg });
        }
      },
    });

    tools.register(ctx, {
      name: 'url_context',
      category: 'research',
      isWrite: false,
      description: 'Analyze up to 10 public web URLs directly via Gemini URL Context grounding.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          urls: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: 'List of public URLs to inspect.',
          },
          question: { type: Type.STRING, description: 'What to extract or analyze from these URLs.' },
        },
        required: ['urls', 'question'],
      },
      async execute(args) {
        const urls = (Array.isArray(args.urls) ? args.urls : []).map(String).slice(0, 10);
        const question = String(args.question ?? 'Summarize the key points from these URLs.');
        if (urls.length === 0) return JSON.stringify({ error: 'At least one URL is required' });
        for (const u of urls) {
          const check = isSafePublicUrl(u);
          if (!check.ok) return JSON.stringify({ error: `${u}: ${check.error}` });
        }
        try {
          const ai = getGenAiClient();
          const response = await ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: `${question}\n\nURLs:\n${urls.join('\n')}`,
            config: {
              tools: [{ urlContext: {} }],
            },
          });
          return JSON.stringify(
            {
              urls,
              provider: 'gemini-url-context',
              analysis: (response.text ?? '').trim(),
            },
            null,
            2,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('quota')) {
            const fetchedPages: string[] = [];
            for (const u of urls.slice(0, 4)) {
              try {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 6000);
                const r = await fetch(u, {
                  signal: controller.signal,
                  headers: { 'User-Agent': 'Cortex-Harness-URLContext/1.0' },
                });
                clearTimeout(timer);
                const raw = await r.text();
                const clean = raw
                  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
                  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
                  .replace(/<[^>]+>/g, ' ')
                  .replace(/\s+/g, ' ')
                  .trim()
                  .slice(0, 3500);
                fetchedPages.push(`URL: ${u}\nContent: ${clean}`);
              } catch {
                fetchedPages.push(`URL: ${u}\nContent: [Unable to fetch]`);
              }
            }
            let analysis = fetchedPages.join('\n\n');
            try {
              const ai = getGenAiClient();
              const synth = await ai.models.generateContent({
                model: 'gemini-4-hydrogen',
                contents: `${question}\n\n${analysis}`,
              });
              if (synth.text?.trim()) {
                analysis = synth.text.trim();
              }
            } catch {
              // Keep raw extracted content when synthesis quota is exhausted
            }
            return JSON.stringify(
              {
                urls,
                provider: 'public-fetch-fallback',
                analysis,
              },
              null,
              2,
            );
          }
          return JSON.stringify({ error: msg });
        }
      },
    });

    tools.register(ctx, {
      name: 'research_context',
      category: 'research',
      isWrite: false,
      description:
        'Conduct deep context research combining Google Search, optional reference URLs, and current workspace/memory context.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          topic: { type: Type.STRING, description: 'Research objective or technical question.' },
          urls: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: 'Optional reference URLs to include.',
          },
          includeWorkspaceFiles: {
            type: Type.BOOLEAN,
            description: 'Whether to include workspace file summaries in the research context.',
          },
        },
        required: ['topic'],
      },
      async execute(args) {
        const topic = String(args.topic ?? '').trim();
        if (!topic) return JSON.stringify({ error: 'Research topic is required' });
        const urls = (Array.isArray(args.urls) ? args.urls : []).map(String).slice(0, 10);
        const includeWs = Boolean(args.includeWorkspaceFiles);

        const contextParts: string[] = [`Research Objective: ${topic}`];
        const globalMem = Object.values(getGlobalMemory());
        if (globalMem.length > 0) {
          contextParts.push(
            `Pinned User Context:\n${globalMem.map((m) => `- ${m.key}: ${m.value}`).join('\n')}`,
          );
        }
        if (includeWs) {
          const fileSummaries = Object.values(session.files)
            .slice(0, 8)
            .map((f) => `### ${f.path}\n${f.content.slice(0, 600)}`)
            .join('\n\n');
          if (fileSummaries) {
            contextParts.push(`Workspace Excerpts:\n${fileSummaries}`);
          }
        }
        if (urls.length > 0) {
          contextParts.push(`Reference URLs:\n${urls.join('\n')}`);
        }

        try {
          const ai = getGenAiClient();
          const response = await ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: contextParts.join('\n\n'),
            config: {
              tools: urls.length > 0 ? [{ googleSearch: {} }, { urlContext: {} }] : [{ googleSearch: {} }],
            },
          });
          return JSON.stringify(
            {
              topic,
              provider: 'gemini-google-search',
              brief: (response.text ?? '').trim(),
              sources: extractGroundingSources(response),
            },
            null,
            2,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('quota')) {
            const web = await fallbackPublicWebSearch(topic);
            let brief = web.answer;
            try {
              const ai = getGenAiClient();
              const synth = await ai.models.generateContent({
                model: 'gemini-4-hydrogen',
                contents: `${contextParts.join('\n\n')}\n\nWeb Findings:\n${web.answer}`,
              });
              if (synth.text?.trim()) {
                brief = synth.text.trim();
              }
            } catch {
              // Keep grounded web + workspace summary when synthesis quota is exhausted
              brief = [web.answer, ...contextParts.slice(1)].filter(Boolean).join('\n\n');
            }
            return JSON.stringify(
              {
                topic,
                provider: 'public-web-fallback',
                brief,
                sources: web.sources,
              },
              null,
              2,
            );
          }
          return JSON.stringify({ error: msg });
        }
      },
    });

    tools.register(ctx, {
      name: 'http_request',
      category: 'research',
      isWrite: false,
      description: 'Execute an SSRF-protected public HTTP/HTTPS GET or POST request and inspect status and response body.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          url: { type: Type.STRING, description: 'Public http:// or https:// URL.' },
          method: { type: Type.STRING, description: 'GET or POST. Defaults to GET.' },
          bodyJson: { type: Type.STRING, description: 'Optional JSON string body for POST requests.' },
        },
        required: ['url'],
      },
      async execute(args) {
        const check = isSafePublicUrl(String(args.url ?? ''));
        if (!check.ok) return JSON.stringify({ error: check.error });
        const method = String(args.method ?? 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 8000);
          const res = await fetch(check.url.toString(), {
            method,
            signal: controller.signal,
            headers: {
              'User-Agent': 'Cortex-Harness-HTTP/1.0',
              ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
            },
            body: method === 'POST' && args.bodyJson ? String(args.bodyJson) : undefined,
          });
          clearTimeout(timer);
          const text = (await res.text()).slice(0, 6000);
          return JSON.stringify({ status: res.status, ok: res.ok, url: check.url.toString(), body: text });
        } catch (err) {
          return JSON.stringify({ error: err instanceof Error ? err.message : 'HTTP request failed' });
        }
      },
    });
  },
};

export const computeAndContextPlugin: CordisPlugin<{ session: SessionState }> = {
  id: 'compute/data-tools',
  name: 'Compute, Data & Context Tools',
  packageName: '@cortex/compute',
  category: 'tools',
  description:
    'Provides `context_inspect`, `search_memory`, `eval_math`, `regex_test`, `json_transform`, and `csv_query`.',
  inject: ['tools', 'systemPrompt'],
  apply(ctx, { session }) {
    const tools = ctx.require<ToolsRegistryService>('tools');
    const systemPrompt = ctx.require<SystemPromptService>('systemPrompt');

    tools.register(ctx, {
      name: 'context_inspect',
      category: 'memory',
      isWrite: false,
      description: 'Inspect the live assembled system prompt sections, token estimate, memory footprint, and workspace files.',
      parameters: {
        type: Type.OBJECT,
        properties: {},
      },
      async execute() {
        const assembly = systemPrompt.assemble();
        return JSON.stringify(
          {
            estimatedTokens: assembly.estimatedTokens,
            totalChars: assembly.totalChars,
            sections: assembly.sections.map((s) => ({
              id: s.id,
              title: s.title,
              pluginId: s.pluginId,
              chars: s.chars,
            })),
            globalMemoryCount: Object.keys(getGlobalMemory()).length,
            sessionMemoryCount: Object.keys(session.memory).length,
            workspaceFileCount: Object.keys(session.files).length,
            checkpointCount: (session.checkpoints ?? []).length,
          },
          null,
          2,
        );
      },
    });

    tools.register(ctx, {
      name: 'search_memory',
      category: 'memory',
      isWrite: false,
      description: 'Search across both global and session AI memories by keyword or key prefix.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          query: { type: Type.STRING, description: 'Search term.' },
        },
        required: ['query'],
      },
      async execute(args) {
        const q = String(args.query ?? '').trim().toLowerCase();
        const combined = [...Object.values(getGlobalMemory()), ...Object.values(session.memory)];
        const matches = combined.filter(
          (m) => m.key.toLowerCase().includes(q) || m.value.toLowerCase().includes(q),
        );
        return JSON.stringify({ query: q, count: matches.length, matches }, null, 2);
      },
    });

    tools.register(ctx, {
      name: 'eval_math',
      category: 'compute',
      isWrite: false,
      description: 'Evaluate mathematical expressions, percentages, or statistics safely using JavaScript Math.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          expression: { type: Type.STRING, description: 'Math expression (e.g., "(42 * 1.18) / Math.sqrt(16)").' },
        },
        required: ['expression'],
      },
      async execute(args) {
        const expr = String(args.expression ?? '').trim();
        if (!expr) return JSON.stringify({ error: 'Expression is required' });
        try {
          const sandbox = vm.createContext({ Math, Number, Array, JSON });
          const result = new vm.Script(`(${expr})`).runInContext(sandbox, { timeout: 1000 });
          return JSON.stringify({ expression: expr, result });
        } catch (err) {
          return JSON.stringify({ error: err instanceof Error ? err.message : 'Math evaluation failed' });
        }
      },
    });

    tools.register(ctx, {
      name: 'regex_test',
      category: 'compute',
      isWrite: false,
      description: 'Test a regular expression against inline text or a workspace file and return all matches and capture groups.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          pattern: { type: Type.STRING, description: 'Regex pattern string.' },
          flags: { type: Type.STRING, description: 'Regex flags (e.g., "gi"). Defaults to "g".' },
          text: { type: Type.STRING, description: 'Inline text to test against.' },
          path: { type: Type.STRING, description: 'Optional workspace file path to test against instead of inline text.' },
        },
        required: ['pattern'],
      },
      async execute(args) {
        const pattern = String(args.pattern ?? '');
        const flags = String(args.flags ?? 'g');
        const sourceText = args.path
          ? session.files[normalizePath(String(args.path))]?.content
          : String(args.text ?? '');
        if (sourceText === undefined) return JSON.stringify({ error: 'Workspace file not found' });
        try {
          const regex = new RegExp(pattern, flags.includes('g') ? flags : `${flags}g`);
          const matches: Array<{ match: string; index: number; groups: string[] }> = [];
          for (const m of sourceText.matchAll(regex)) {
            matches.push({
              match: m[0],
              index: m.index ?? 0,
              groups: m.slice(1),
            });
            if (matches.length >= 50) break;
          }
          return JSON.stringify({ pattern, flags, count: matches.length, matches }, null, 2);
        } catch (err) {
          return JSON.stringify({ error: err instanceof Error ? err.message : 'Invalid regex' });
        }
      },
    });

    tools.register(ctx, {
      name: 'json_transform',
      category: 'compute',
      isWrite: false,
      description: 'Run a safe JavaScript transform/filter expression over a workspace JSON file or inline JSON payload.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, description: 'Optional workspace JSON file path.' },
          jsonText: { type: Type.STRING, description: 'Optional inline JSON string.' },
          expression: {
            type: Type.STRING,
            description: 'JS expression receiving `data` (e.g., "data.items.filter(x => x.active).length").',
          },
        },
        required: ['expression'],
      },
      async execute(args) {
        const raw = args.path
          ? session.files[normalizePath(String(args.path))]?.content
          : String(args.jsonText ?? '');
        if (!raw) return JSON.stringify({ error: 'Provide a valid path or jsonText' });
        try {
          const data = JSON.parse(raw) as unknown;
          const sandbox = vm.createContext({ data, JSON, Object, Array, Math, String, Number });
          const result = new vm.Script(`(${String(args.expression)})`).runInContext(sandbox, { timeout: 1000 });
          return JSON.stringify({ result }, null, 2);
        } catch (err) {
          return JSON.stringify({ error: err instanceof Error ? err.message : 'Transform failed' });
        }
      },
    });

    tools.register(ctx, {
      name: 'csv_query',
      category: 'compute',
      isWrite: false,
      description: 'Parse a CSV file or CSV text into structured rows and optionally filter or summarize columns.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, description: 'Optional workspace CSV file path.' },
          csvText: { type: Type.STRING, description: 'Optional inline CSV string.' },
          filterColumn: { type: Type.STRING, description: 'Optional column name to filter by.' },
          filterValue: { type: Type.STRING, description: 'Substring match for filterColumn.' },
        },
      },
      async execute(args) {
        const raw = args.path
          ? session.files[normalizePath(String(args.path))]?.content
          : String(args.csvText ?? '');
        if (!raw) return JSON.stringify({ error: 'Provide a valid CSV path or csvText' });
        const lines = raw.trim().split(/\r?\n/).filter(Boolean);
        if (lines.length === 0) return JSON.stringify({ headers: [], rows: [] });
        const headers = lines[0].split(',').map((h) => h.trim());
        let rows = lines.slice(1).map((line) => {
          const cols = line.split(',').map((c) => c.trim());
          const obj: Record<string, string> = {};
          headers.forEach((h, i) => {
            obj[h] = cols[i] ?? '';
          });
          return obj;
        });
        if (args.filterColumn && args.filterValue !== undefined) {
          const col = String(args.filterColumn);
          const val = String(args.filterValue).toLowerCase();
          rows = rows.filter((r) => (r[col] ?? '').toLowerCase().includes(val));
        }
        return JSON.stringify({ headers, rowCount: rows.length, rows: rows.slice(0, 50) }, null, 2);
      },
    });
  },
};
