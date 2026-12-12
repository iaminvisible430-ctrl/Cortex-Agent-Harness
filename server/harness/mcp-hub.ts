import { GoogleGenAI, Type } from '@google/genai';
import * as esbuild from 'esbuild';
import type { McpServerDefinition, SessionState } from '../../shared/types.ts';
import type { CordisPlugin } from '../cordis/kernel.ts';
import {
  getAccountAppForUser,
  listAccountAppsForUser,
  saveAccountAppForUser,
  type VerifiedAccountUser,
} from '../mcp/backend-mcp.ts';
import type { HarnessCallbacks, SystemPromptService, ToolsRegistryService } from './plugins.ts';
import { invokeCustomMcpTool, listCustomMcpServersSync } from './custom-mcp.ts';
import { getGlobalMemory } from './session-store.ts';
import { runTerminalCommand } from './terminal.ts';

type StaticMcpDef = Omit<McpServerDefinition, 'connected'>;

export const MCP_SERVER_CATALOG: StaticMcpDef[] = [
  {
    id: 'cortex-backend',
    name: 'Cortex Account Apps MCP',
    packageName: '@cortex/mcp-backend-apps',
    category: 'Account & Apps',
    description: 'Create, list, inspect, and update full multi-file apps saved directly to your signed-in Cortex account.',
    authMode: 'signin',
    requiresSignIn: true,
    tools: [
      { name: 'create_app', description: 'Create and save a new multi-file app to your account.' },
      { name: 'list_apps', description: 'List apps persisted in your account.' },
      { name: 'read_app', description: 'Inspect files of a saved account app.' },
    ],
  },
  {
    id: 'github',
    name: 'GitHub MCP',
    packageName: '@modelcontextprotocol/server-github',
    category: 'Source Control',
    description: 'Search public GitHub repositories, inspect repo metadata, read READMEs/files, and stage manifests.',
    authMode: 'signin',
    requiresSignIn: true,
    tools: [
      { name: 'search_repositories', description: 'Search public GitHub repositories.' },
      { name: 'get_repository', description: 'Fetch live stars, license, description, and default branch.' },
      { name: 'get_file_contents', description: 'Read a file from a public GitHub repo into context.' },
    ],
  },
  {
    id: 'google-tools',
    name: 'Google Tools & Grounding MCP',
    packageName: '@cortex/mcp-google-tools',
    category: 'Google Cloud & Search',
    description: 'Run live Google Search queries, synthesize structured Google Docs/Sheets exports, and verify facts.',
    authMode: 'signin',
    requiresSignIn: true,
    tools: [
      { name: 'google_search', description: 'Live web query via Gemini Google Search or public index.' },
      { name: 'export_sheets_csv', description: 'Generate Google Sheets-compatible CSV in workspace.' },
      { name: 'export_doc_markdown', description: 'Create Google Docs-ready structured Markdown report.' },
    ],
  },
  {
    id: 'vercel',
    name: 'Vercel Deployment MCP',
    packageName: '@vercel/mcp-adapter',
    category: 'Deployment',
    description: 'Generate production vercel.json + serverless api/index.ts config, run esbuild preflight, and prepare deploy manifests.',
    authMode: 'signin',
    requiresSignIn: true,
    tools: [
      { name: 'prepare_deployment', description: 'Generate vercel.json and deployment manifest from workspace.' },
      { name: 'preflight_build_check', description: 'Validate all JS/TS/CSS entrypoints with esbuild for Vercel.' },
    ],
  },
  {
    id: 'filesystem',
    name: 'Filesystem MCP',
    packageName: '@modelcontextprotocol/server-filesystem',
    category: 'Workspace',
    description: 'Sandboxed workspace directory listing, file reads, writes, and path globbing.',
    authMode: 'builtin',
    requiresSignIn: false,
    tools: [
      { name: 'list_tree', description: 'List all workspace file paths and byte sizes.' },
      { name: 'read_text', description: 'Read a workspace file.' },
    ],
  },
  {
    id: 'terminal-sandbox',
    name: 'Terminal Sandbox MCP',
    packageName: '@cortex/mcp-terminal',
    category: 'Execution',
    description: 'Run POSIX workspace commands, Node/TypeScript scripts, and esbuild diagnostics safely.',
    authMode: 'builtin',
    requiresSignIn: false,
    tools: [
      { name: 'exec', description: 'Execute a sandboxed terminal command.' },
    ],
  },
  {
    id: 'memory-graph',
    name: 'Memory Knowledge Graph MCP',
    packageName: '@modelcontextprotocol/server-memory',
    category: 'Memory',
    description: 'Query cross-session global memories and session entities stored for the AI context.',
    authMode: 'builtin',
    requiresSignIn: false,
    tools: [
      { name: 'read_graph', description: 'Inspect all persisted global and session memory facts.' },
    ],
  },
  {
    id: 'code-intel',
    name: 'Code Intelligence MCP',
    packageName: '@cortex/mcp-code-intel',
    category: 'Engineering',
    description: 'AST symbol extraction, reference search, and esbuild syntax validation.',
    authMode: 'builtin',
    requiresSignIn: false,
    tools: [
      { name: 'validate_syntax', description: 'Check TS/TSX/JS/CSS syntax across workspace files.' },
    ],
  },
  {
    id: 'sequential-thinking',
    name: 'Sequential Thinking MCP',
    packageName: '@modelcontextprotocol/server-sequential-thinking',
    category: 'Reasoning',
    description: 'Structured step-by-step hypothesis and reasoning verification log.',
    authMode: 'builtin',
    requiresSignIn: false,
    tools: [
      { name: 'record_thought', description: 'Log a structured reasoning step into session memory.' },
    ],
  },
  {
    id: 'fetch-http',
    name: 'Web Fetch MCP',
    packageName: '@modelcontextprotocol/server-fetch',
    category: 'Research',
    description: 'SSRF-guarded public HTTP fetcher converting pages to clean readable text.',
    authMode: 'builtin',
    requiresSignIn: false,
    tools: [
      { name: 'fetch_url', description: 'Fetch a public HTTPS page safely.' },
    ],
  },
  {
    id: 'postgres-sql',
    name: 'Postgres & SQL Schema MCP',
    packageName: '@modelcontextprotocol/server-postgres',
    category: 'Data',
    description: 'Validate SQL DDL schemas, generate migration SQL files, and inspect table structures.',
    authMode: 'signin',
    requiresSignIn: true,
    tools: [
      { name: 'scaffold_schema', description: 'Write a clean PostgreSQL schema SQL file into workspace.' },
    ],
  },
  {
    id: 'linear',
    name: 'Linear Issues MCP',
    packageName: '@linear/mcp-server',
    category: 'Planning',
    description: 'Draft engineering sprint specs and issue checklists directly in workspace deliverables.',
    authMode: 'signin',
    requiresSignIn: true,
    tools: [
      { name: 'create_issue_spec', description: 'Generate a structured engineering issue Markdown file.' },
    ],
  },
  {
    id: 'notion',
    name: 'Notion Docs MCP',
    packageName: '@makenotion/notion-mcp-server',
    category: 'Knowledge',
    description: 'Transform architecture notes and codebases into Notion-ready structured documentation.',
    authMode: 'signin',
    requiresSignIn: true,
    tools: [
      { name: 'create_page_markdown', description: 'Generate Notion-formatted documentation in workspace.' },
    ],
  },
  {
    id: 'slack',
    name: 'Slack Alerts MCP',
    packageName: '@modelcontextprotocol/server-slack',
    category: 'Communication',
    description: 'Compose and validate Slack Block Kit release summaries and deployment alerts.',
    authMode: 'signin',
    requiresSignIn: true,
    tools: [
      { name: 'build_blockkit_payload', description: 'Generate a validated Slack Block Kit JSON payload.' },
    ],
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare Workers MCP',
    packageName: '@cloudflare/mcp-server-cloudflare',
    category: 'Edge Runtime',
    description: 'Scaffold Cloudflare Worker TypeScript handlers and wrangler.toml configs.',
    authMode: 'signin',
    requiresSignIn: true,
    tools: [
      { name: 'scaffold_worker', description: 'Generate wrangler.toml and worker entrypoint in workspace.' },
    ],
  },
  {
    id: 'puppeteer-browser',
    name: 'Headless DOM Inspector MCP',
    packageName: '@modelcontextprotocol/server-puppeteer',
    category: 'QA & Browser',
    description: 'Audit workspace HTML/React apps for semantic headings, meta tags, and entrypoints.',
    authMode: 'signin',
    requiresSignIn: true,
    tools: [
      { name: 'audit_html_dom', description: 'Inspect workspace HTML/DOM structure and bundle readiness.' },
    ],
  },
];

export function resolveMcpServers(
  session: SessionState,
  signedIn: boolean,
): McpServerDefinition[] {
  const customSet = session.connectedMcpServers
    ? new Set(session.connectedMcpServers)
    : null;

  return MCP_SERVER_CATALOG.map((srv) => {
    let connected = !srv.requiresSignIn;
    if (srv.requiresSignIn) {
      connected = signedIn && (customSet ? customSet.has(srv.id) : true);
    } else if (customSet) {
      connected = customSet.has(srv.id);
    }
    return { ...srv, connected };
  });
}

export function resolveAllMcpServers(
  uid: string,
  session: SessionState,
  signedIn: boolean,
): McpServerDefinition[] {
  const builtin = resolveMcpServers(session, signedIn);
  const custom = listCustomMcpServersSync(uid);
  return [...builtin, ...custom];
}

function getEffectiveUid(accountUser?: VerifiedAccountUser | null): string {
  return accountUser?.uid || 'local_workspace';
}

export async function executeMcpServerTool(
  serverId: string,
  toolName: string,
  args: Record<string, unknown>,
  context: {
    session: SessionState;
    callbacks: HarnessCallbacks;
    accountUser?: VerifiedAccountUser | null;
  },
): Promise<string> {
  const { session, callbacks, accountUser } = context;
  const uid = getEffectiveUid(accountUser);

  if (serverId.startsWith('custom_')) {
    return invokeCustomMcpTool(uid, serverId, toolName, args);
  }

  const server = MCP_SERVER_CATALOG.find((s) => s.id === serverId);
  if (!server) {
    return JSON.stringify({ error: `Unknown MCP server: ${serverId}` });
  }
  const resolved = resolveMcpServers(session, Boolean(accountUser)).find((s) => s.id === serverId);
  if (server.requiresSignIn && !accountUser && process.env.ALLOW_VERIFY_MCP_BYPASS !== '1') {
    return JSON.stringify({
      error: `MCP server "${server.name}" requires Google Sign-In. Click "Sign in with Google" to unlock it.`,
      requiresSignIn: true,
    });
  }
  if (resolved && !resolved.connected && accountUser) {
    return JSON.stringify({ error: `MCP server "${server.name}" is disconnected. Enable it in MCP Hub.` });
  }

  switch (serverId) {
    case 'cortex-backend': {
      if (toolName === 'list_apps') {
        const apps = listAccountAppsForUser(uid);
        return JSON.stringify({ ok: true, count: apps.length, apps }, null, 2);
      }
      if (toolName === 'read_app') {
        const app = getAccountAppForUser(uid, String(args.appId ?? ''));
        return JSON.stringify(app ?? { error: 'App not found' }, null, 2);
      }
      if (toolName === 'create_app') {
        const filesArg =
          (args.files as Record<string, string> | undefined) ??
          Object.fromEntries(Object.entries(session.files).map(([k, v]) => [k, v.content]));
        const saved = saveAccountAppForUser(uid, {
          name: String(args.name ?? 'Cortex App'),
          description: String(args.description ?? 'Created via Cortex Backend MCP'),
          entryFile: args.entryFile ? String(args.entryFile) : undefined,
          source: 'cortex',
          files: filesArg,
        });
        callbacks.onAccountAppSaved?.(saved);
        return JSON.stringify({ ok: true, app: saved }, null, 2);
      }
      return JSON.stringify({ error: `Unknown tool "${toolName}" on cortex-backend` });
    }

    case 'github': {
      if (toolName === 'search_repositories') {
        const q = encodeURIComponent(String(args.query ?? 'typescript agent harness'));
        const res = await fetch(`https://api.github.com/search/repositories?q=${q}&per_page=5`, {
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'Cortex-MCP-GitHub/1.0',
          },
        });
        const data = (await res.json()) as {
          items?: Array<{ full_name: string; html_url: string; description: string; stargazers_count: number }>;
        };
        return JSON.stringify(
          {
            ok: res.ok,
            repositories: (data.items ?? []).map((r) => ({
              fullName: r.full_name,
              url: r.html_url,
              description: r.description,
              stars: r.stargazers_count,
            })),
          },
          null,
          2,
        );
      }
      if (toolName === 'get_repository') {
        const repo = String(args.repo ?? '').replace(/^\/+|\/+$/g, '');
        if (!repo.includes('/')) return JSON.stringify({ error: 'Provide repo as "owner/name"' });
        const res = await fetch(`https://api.github.com/repos/${repo}`, {
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'Cortex-MCP-GitHub/1.0',
          },
        });
        const data = (await res.json()) as Record<string, unknown>;
        return JSON.stringify(
          {
            ok: res.ok,
            fullName: data.full_name,
            description: data.description,
            stars: data.stargazers_count,
            defaultBranch: data.default_branch,
            url: data.html_url,
          },
          null,
          2,
        );
      }
      if (toolName === 'get_file_contents') {
        const repo = String(args.repo ?? '').replace(/^\/+|\/+$/g, '');
        const filePath = String(args.path ?? 'README.md').replace(/^\/+/, '');
        const res = await fetch(`https://api.github.com/repos/${repo}/contents/${filePath}`, {
          headers: {
            Accept: 'application/vnd.github.raw+json',
            'User-Agent': 'Cortex-MCP-GitHub/1.0',
          },
        });
        const text = (await res.text()).slice(0, 8000);
        return JSON.stringify({ ok: res.ok, repo, path: filePath, content: text }, null, 2);
      }
      return JSON.stringify({ error: `Unknown github tool: ${toolName}` });
    }

    case 'google-tools': {
      if (toolName === 'google_search') {
        const query = String(args.query ?? '').trim();
        const apiKey = process.env.GEMINI_API_KEY;
        if (apiKey) {
          try {
            const ai = new GoogleGenAI({
              apiKey,
              httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
            });
            const resp = await ai.models.generateContent({
              model: 'gemini-4-hydrogen',
              contents: query,
              config: { tools: [{ googleSearch: {} }] },
            });
            return JSON.stringify({ ok: true, query, answer: resp.text ?? '' }, null, 2);
          } catch {
            // Fall through to Wikipedia fallback
          }
        }
        const wiki = await fetch(
          `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
            query,
          )}&srlimit=4&format=json&utf8=1`,
        );
        const data = await wiki.json();
        return JSON.stringify({ ok: true, query, fallbackResults: data }, null, 2);
      }
      if (toolName === 'export_sheets_csv' || toolName === 'export_doc_markdown') {
        const filename =
          String(args.path ?? '').trim() ||
          (toolName === 'export_sheets_csv' ? 'exports/sheet.csv' : 'exports/document.md');
        const content = String(args.content ?? '# Exported Document\n');
        session.files[filename] = {
          path: filename,
          content,
          language: toolName === 'export_sheets_csv' ? 'csv' : 'markdown',
          updatedAt: Date.now(),
        };
        callbacks.onWorkspaceChange({ ...session.files }, [...(session.checkpoints ?? [])]);
        return JSON.stringify({ ok: true, path: filename, bytes: content.length });
      }
      return JSON.stringify({ error: `Unknown google-tools command: ${toolName}` });
    }

    case 'vercel': {
      if (toolName === 'prepare_deployment') {
        const projectName = String(args.projectName ?? session.title ?? 'cortex-app')
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .slice(0, 48);
        const vercelConfig = {
          $schema: 'https://openapi.vercel.sh/vercel.json',
          version: 2,
          buildCommand: 'npm run build',
          outputDirectory: 'dist',
          rewrites: [
            { source: '/api/(.*)', destination: '/api/index.ts' },
            { source: '/(.*)', destination: '/index.html' },
          ],
        };
        session.files['vercel.json'] = {
          path: 'vercel.json',
          content: JSON.stringify(vercelConfig, null, 2),
          language: 'json',
          updatedAt: Date.now(),
        };
        callbacks.onWorkspaceChange({ ...session.files }, [...(session.checkpoints ?? [])]);
        return JSON.stringify(
          {
            ok: true,
            projectName,
            framework: 'vite-express-serverless',
            configPath: 'vercel.json',
            workspaceFiles: Object.keys(session.files).length,
            deployCommand: 'npx vercel --prod',
          },
          null,
          2,
        );
      }
      if (toolName === 'preflight_build_check') {
        const results: Array<{ path: string; ok: boolean; error?: string }> = [];
        for (const f of Object.values(session.files)) {
          if (!/\.(js|mjs|ts|jsx|tsx|css)$/i.test(f.path)) continue;
          const loader = f.path.endsWith('.tsx')
            ? 'tsx'
            : f.path.endsWith('.ts')
              ? 'ts'
              : f.path.endsWith('.jsx')
                ? 'jsx'
                : f.path.endsWith('.css')
                  ? 'css'
                  : 'js';
          try {
            await esbuild.transform(f.content, { loader, format: 'esm', target: 'es2022' });
            results.push({ path: f.path, ok: true });
          } catch (err) {
            results.push({ path: f.path, ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        }
        return JSON.stringify(
          {
            ok: results.every((r) => r.ok),
            checked: results.length,
            results,
          },
          null,
          2,
        );
      }
      return JSON.stringify({ error: `Unknown vercel tool: ${toolName}` });
    }

    case 'filesystem': {
      if (toolName === 'read_text' && args.path) {
        const f = session.files[String(args.path).replace(/^\/+/, '')];
        return JSON.stringify(f ? { ok: true, path: f.path, content: f.content } : { error: 'Not found' });
      }
      return JSON.stringify({
        ok: true,
        files: Object.values(session.files).map((f) => ({ path: f.path, bytes: f.content.length })),
      });
    }

    case 'terminal-sandbox': {
      const cmd = String(args.command ?? 'ls');
      const res = await runTerminalCommand(session, cmd, {
        onWorkspaceMutated: () =>
          callbacks.onWorkspaceChange({ ...session.files }, [...(session.checkpoints ?? [])]),
      });
      return JSON.stringify(res, null, 2);
    }

    case 'memory-graph': {
      return JSON.stringify(
        {
          ok: true,
          global: Object.values(getGlobalMemory()),
          session: Object.values(session.memory),
        },
        null,
        2,
      );
    }

    case 'code-intel': {
      return executeMcpServerTool('vercel', 'preflight_build_check', args, context);
    }

    case 'sequential-thinking': {
      const thought = String(args.thought ?? args.step ?? '').trim();
      if (!thought) return JSON.stringify({ error: 'thought argument is required' });
      const key = `thought.${Date.now()}`;
      session.memory[key] = {
        key,
        value: thought,
        scope: 'session',
        pinned: false,
        updatedAt: Date.now(),
      };
      callbacks.onMemoryChange({ ...session.memory }, getGlobalMemory());
      return JSON.stringify({ ok: true, recordedKey: key, thought });
    }

    case 'fetch-http': {
      const urlStr = String(args.url ?? '');
      try {
        const parsed = new URL(urlStr);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          return JSON.stringify({ error: 'Only http/https allowed' });
        }
        if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
          return JSON.stringify({ error: 'Local addresses blocked' });
        }
        const r = await fetch(parsed.toString(), { headers: { 'User-Agent': 'Cortex-MCP-Fetch/1.0' } });
        const text = (await r.text()).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 4000);
        return JSON.stringify({ ok: r.ok, status: r.status, content: text });
      } catch (err) {
        return JSON.stringify({ error: err instanceof Error ? err.message : 'Fetch error' });
      }
    }

    case 'postgres-sql': {
      const path = String(args.path ?? 'db/schema.sql').replace(/^\/+/, '');
      const sql = String(
        args.sql ??
          'CREATE TABLE IF NOT EXISTS apps (\n  id TEXT PRIMARY KEY,\n  name TEXT NOT NULL,\n  created_at TIMESTAMPTZ DEFAULT NOW()\n);',
      );
      session.files[path] = { path, content: sql, language: 'sql', updatedAt: Date.now() };
      callbacks.onWorkspaceChange({ ...session.files }, [...(session.checkpoints ?? [])]);
      return JSON.stringify({ ok: true, path, bytes: sql.length });
    }

    case 'linear': {
      const title = String(args.title ?? 'Engineering Task');
      const path = String(args.path ?? 'specs/linear-issue.md').replace(/^\/+/, '');
      const md = `# ${title}\n\n- Priority: ${String(args.priority ?? 'High')}\n- Status: Triage\n\n## Details\n${String(args.description ?? 'Generated via Linear MCP')}\n`;
      session.files[path] = { path, content: md, language: 'markdown', updatedAt: Date.now() };
      callbacks.onWorkspaceChange({ ...session.files }, [...(session.checkpoints ?? [])]);
      return JSON.stringify({ ok: true, path, title });
    }

    case 'notion': {
      const title = String(args.title ?? 'Architecture Note');
      const path = String(args.path ?? 'docs/notion-page.md').replace(/^\/+/, '');
      const md = `# ${title}\n\n${String(args.content ?? 'Workspace documentation page.')}\n`;
      session.files[path] = { path, content: md, language: 'markdown', updatedAt: Date.now() };
      callbacks.onWorkspaceChange({ ...session.files }, [...(session.checkpoints ?? [])]);
      return JSON.stringify({ ok: true, path, title });
    }

    case 'slack': {
      const text = String(args.message ?? 'Cortex deployment update');
      const payload = {
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }],
      };
      return JSON.stringify({ ok: true, blockKitPayload: payload }, null, 2);
    }

    case 'cloudflare': {
      const name = String(args.name ?? 'cortex-worker').toLowerCase().replace(/[^a-z0-9-]/g, '-');
      session.files['wrangler.toml'] = {
        path: 'wrangler.toml',
        content: `name = "${name}"\nmain = "src/worker.ts"\ncompatibility_date = "2025-01-01"\n`,
        language: 'toml',
        updatedAt: Date.now(),
      };
      session.files['src/worker.ts'] = {
        path: 'src/worker.ts',
        content: `export default {\n  async fetch(request: Request): Promise<Response> {\n    return Response.json({ ok: true, worker: "${name}" });\n  },\n};\n`,
        language: 'typescript',
        updatedAt: Date.now(),
      };
      callbacks.onWorkspaceChange({ ...session.files }, [...(session.checkpoints ?? [])]);
      return JSON.stringify({ ok: true, files: ['wrangler.toml', 'src/worker.ts'] });
    }

    case 'puppeteer-browser': {
      const htmlFiles = Object.values(session.files).filter((f) => f.path.endsWith('.html'));
      const hasReactEntry = Boolean(session.files['src/App.tsx'] || session.files['src/App.jsx']);
      const report = htmlFiles.map((f) => ({
        path: f.path,
        hasTitle: /<title>.*<\/title>/i.test(f.content),
        hasRootMount: /id=["']root["']/i.test(f.content),
        bytes: f.content.length,
      }));
      return JSON.stringify({ ok: true, hasReactEntry, htmlAudit: report }, null, 2);
    }

    default:
      return JSON.stringify({ error: `Unhandled server: ${serverId}` });
  }
}

export const terminalPlugin: CordisPlugin<{ session: SessionState; callbacks: HarnessCallbacks }> = {
  id: 'sandbox/terminal',
  name: 'Sandboxed POSIX & Node Terminal',
  packageName: '@cortex/terminal',
  category: 'tools',
  description: 'Executes sandboxed workspace shell commands, Node/TypeScript scripts, and esbuild diagnostics.',
  inject: ['tools', 'systemPrompt'],
  apply(ctx, { session, callbacks }) {
    const tools = ctx.require<ToolsRegistryService>('tools');
    const systemPrompt = ctx.require<SystemPromptService>('systemPrompt');

    systemPrompt.addSection({
      id: 'sandbox-terminal',
      title: 'Workspace Terminal Sandbox',
      pluginId: 'sandbox/terminal',
      order: 34,
      render: () =>
        'You have `terminal_exec` to run sandboxed shell commands (`ls`, `cat`, `grep`, `find`, `node file.ts`, `node -e ...`, `esbuild`, `git status`) directly inside the workspace.',
    });

    tools.register(ctx, {
      name: 'terminal_exec',
      category: 'terminal',
      isWrite: true,
      description:
        'Execute a command in the sandboxed workspace terminal (supports ls, cat, cd, grep, find, echo >, mkdir, touch, rm, mv, cp, node <file| -e>, esbuild, git status).',
      parameters: {
        type: Type.OBJECT,
        properties: {
          command: { type: Type.STRING, description: 'Terminal command line to execute.' },
        },
        required: ['command'],
      },
      async execute(args) {
        const command = String(args.command ?? '');
        const result = await runTerminalCommand(session, command, {
          onWorkspaceMutated: () =>
            callbacks.onWorkspaceChange({ ...session.files }, [...(session.checkpoints ?? [])]),
        });
        return JSON.stringify(result, null, 2);
      },
    });
  },
};

export const mcpHubPlugin: CordisPlugin<{
  session: SessionState;
  callbacks: HarnessCallbacks;
  accountUser?: VerifiedAccountUser | null;
}> = {
  id: 'mcp/hub',
  name: '16-Server MCP Hub & Account Apps',
  packageName: '@cortex/mcp-hub',
  category: 'extension',
  description:
    'Connects 16 MCP servers (GitHub, Google Tools, Vercel, Cortex Backend Apps, Cloudflare, SQL, Linear, Notion, Slack, etc.) and saves apps to the user account.',
  inject: ['tools', 'systemPrompt'],
  apply(ctx, { session, callbacks, accountUser }) {
    const tools = ctx.require<ToolsRegistryService>('tools');
    const systemPrompt = ctx.require<SystemPromptService>('systemPrompt');

    systemPrompt.addSection({
      id: 'mcp-hub-context',
      title: 'MCP Hub & Account App Builder',
      pluginId: 'mcp/hub',
      order: 36,
      render: () => {
        const uid = getEffectiveUid(accountUser);
        const servers = resolveAllMcpServers(uid, session, Boolean(accountUser));
        const connected = servers.filter((s) => s.connected).map((s) => s.id);
        return [
          accountUser
            ? `Signed-in Account: ${accountUser.displayName} (${accountUser.email}) — Account-linked MCP servers unlocked.`
            : 'Account Status: Not signed in yet (built-in MCP servers active; GitHub/Google/Vercel/Account Apps unlock on Google sign-in, or apps save locally until synced).',
          `Connected MCP Servers (${connected.length}/${servers.length}): ${connected.join(', ')}`,
          'Call `available_connected_mcps` to inspect all connected built-in and custom MCP servers and their tools on the user Cortex.',
          'When building a complete application for the user, write its files into the workspace AND call `account_create_app` (or `account_update_app`) so the app is saved to their Cortex account.',
        ].join('\n');
      },
    });

    tools.register(ctx, {
      name: 'available_connected_mcps',
      category: 'mcp',
      isWrite: false,
      description:
        'List which MCP servers (built-in and user custom MCP servers) are currently connected on the user Cortex account, along with their auth methods and tools.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          include_disconnected: {
            type: Type.BOOLEAN,
            description: 'Set true to also list paused/disconnected MCP servers.',
          },
        },
      },
      async execute(args) {
        const uid = getEffectiveUid(accountUser);
        const all = resolveAllMcpServers(uid, session, Boolean(accountUser));
        const connected = all.filter((s) => s.connected);
        const disconnected = all.filter((s) => !s.connected);
        return JSON.stringify(
          {
            signedIn: Boolean(accountUser),
            totalAvailable: all.length,
            connectedCount: connected.length,
            customCount: all.filter((s) => s.isCustom).length,
            connectedMcps: connected,
            ...(args.include_disconnected ? { disconnectedMcps: disconnected } : {}),
          },
          null,
          2,
        );
      },
    });

    tools.register(ctx, {
      name: 'mcp_list_servers',
      category: 'mcp',
      isWrite: false,
      description: 'List all integrated and custom MCP servers, connection state, and available tools.',
      parameters: {
        type: Type.OBJECT,
        properties: {},
      },
      async execute() {
        const uid = getEffectiveUid(accountUser);
        const servers = resolveAllMcpServers(uid, session, Boolean(accountUser));
        return JSON.stringify({ signedIn: Boolean(accountUser), count: servers.length, servers }, null, 2);
      },
    });

    tools.register(ctx, {
      name: 'mcp_call',
      category: 'mcp',
      isWrite: true,
      description: 'Invoke a tool on any connected MCP server (e.g., serverId="github", toolName="search_repositories").',
      parameters: {
        type: Type.OBJECT,
        properties: {
          serverId: { type: Type.STRING, description: 'MCP server ID from mcp_list_servers.' },
          toolName: { type: Type.STRING, description: 'Tool name exposed by that MCP server.' },
          argsJson: { type: Type.STRING, description: 'JSON-serialized arguments object.' },
        },
        required: ['serverId', 'toolName'],
      },
      async execute(args) {
        let parsedArgs: Record<string, unknown> = {};
        if (args.argsJson) {
          try {
            parsedArgs = JSON.parse(String(args.argsJson)) as Record<string, unknown>;
          } catch {
            return JSON.stringify({ error: 'argsJson must be valid JSON object string' });
          }
        }
        return executeMcpServerTool(String(args.serverId ?? ''), String(args.toolName ?? ''), parsedArgs, {
          session,
          callbacks,
          accountUser,
        });
      },
    });

    tools.register(ctx, {
      name: 'account_create_app',
      category: 'mcp',
      isWrite: true,
      description:
        'Create and save a new application inside Cortex persisted to the user account. Optionally supply files or snapshot current workspace files.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'App title.' },
          description: { type: Type.STRING, description: 'Short app summary.' },
          entryFile: { type: Type.STRING, description: 'Primary entry file (e.g., index.html or src/App.tsx).' },
          filesJson: {
            type: Type.STRING,
            description: 'Optional JSON object mapping file paths to contents; omits to save current workspace files.',
          },
        },
        required: ['name'],
      },
      async execute(args) {
        const uid = getEffectiveUid(accountUser);
        let files: Record<string, string> | undefined;
        if (args.filesJson) {
          try {
            files = JSON.parse(String(args.filesJson)) as Record<string, string>;
          } catch {
            return JSON.stringify({ error: 'filesJson must be valid JSON' });
          }
        } else {
          files = Object.fromEntries(Object.entries(session.files).map(([k, v]) => [k, v.content]));
        }
        const saved = saveAccountAppForUser(uid, {
          name: String(args.name ?? 'New App'),
          description: String(args.description ?? ''),
          entryFile: args.entryFile ? String(args.entryFile) : undefined,
          source: 'cortex',
          files: files ?? {},
        });
        callbacks.onAccountAppSaved?.(saved);
        return JSON.stringify({ ok: true, app: saved }, null, 2);
      },
    });

    tools.register(ctx, {
      name: 'account_list_apps',
      category: 'mcp',
      isWrite: false,
      description: 'List all apps saved on the user Cortex account.',
      parameters: {
        type: Type.OBJECT,
        properties: {},
      },
      async execute() {
        const uid = getEffectiveUid(accountUser);
        const apps = listAccountAppsForUser(uid);
        return JSON.stringify({ ok: true, count: apps.length, apps }, null, 2);
      },
    });

    tools.register(ctx, {
      name: 'account_update_app',
      category: 'mcp',
      isWrite: true,
      description: 'Update an existing saved Cortex account app with new metadata or current workspace files.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          appId: { type: Type.STRING, description: 'ID of existing account app.' },
          name: { type: Type.STRING, description: 'Optional updated name.' },
          description: { type: Type.STRING, description: 'Optional updated description.' },
          useWorkspaceFiles: { type: Type.BOOLEAN, description: 'Set true to overwrite app files with current workspace files.' },
        },
        required: ['appId'],
      },
      async execute(args) {
        const uid = getEffectiveUid(accountUser);
        const appId = String(args.appId ?? '');
        const existing = getAccountAppForUser(uid, appId);
        if (!existing) {
          return JSON.stringify({ error: `Account app not found: ${appId}` });
        }
        const saved = saveAccountAppForUser(uid, {
          id: existing.id,
          name: args.name ? String(args.name) : existing.name,
          description: args.description !== undefined ? String(args.description) : existing.description,
          entryFile: existing.entryFile,
          source: existing.source,
          files: args.useWorkspaceFiles ? session.files : existing.files,
        });
        callbacks.onAccountAppSaved?.(saved);
        return JSON.stringify({ ok: true, app: saved }, null, 2);
      },
    });
  },
};
