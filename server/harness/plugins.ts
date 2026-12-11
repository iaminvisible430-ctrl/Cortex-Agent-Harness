import vm from 'node:vm';
import type { FunctionDeclaration, Schema } from '@google/genai';
import { Type } from '@google/genai';
import type {
  AccountApp,
  CustomPluginSpec,
  MemoryEntry,
  PlanState,
  PromptAssembly,
  PromptSectionSnapshot,
  SessionState,
  TodoItem,
  ToolCategory,
  ToolVerificationResult,
  WorkspaceCheckpoint,
  WorkspaceFile,
} from '../../shared/types.ts';
import { CordisContext, type CordisPlugin } from '../cordis/kernel.ts';
import { deleteAccountAppForUser, type VerifiedAccountUser } from '../mcp/backend-mcp.ts';
import {
  codeIntelligencePlugin,
  computeAndContextPlugin,
  partialEditPlugin,
  webResearchPlugin,
} from './advanced-plugins.ts';
import { mcpHubPlugin, terminalPlugin } from './mcp-hub.ts';
import { PRESETS } from './presets.ts';
import {
  deleteGlobalMemoryEntry,
  getGlobalMemory,
  setGlobalMemoryEntry,
} from './session-store.ts';

export interface RegisteredTool {
  name: string;
  description: string;
  category: ToolCategory;
  isWrite: boolean;
  parameters: Schema;
  execute: (args: Record<string, unknown>) => Promise<string>;
}

export interface SystemPromptSection {
  id: string;
  title: string;
  pluginId: string;
  order: number;
  render: () => string;
}

export interface SystemPromptService {
  addSection(section: SystemPromptSection): () => void;
  assemble(): PromptAssembly;
}

export interface ToolsRegistryService {
  mode: 'native' | 'ptc';
  register(ctx: CordisContext, tool: RegisteredTool): () => void;
  list(): RegisteredTool[];
  get(name: string): RegisteredTool | undefined;
  toFunctionDeclarations(disabledTools: string[]): FunctionDeclaration[];
}

export interface LoopGuardService {
  recordAndCheck(toolName: string, args: Record<string, unknown>): string | null;
}

export interface HarnessCallbacks {
  onWorkspaceChange: (
    files: Record<string, WorkspaceFile>,
    checkpoints?: WorkspaceCheckpoint[],
  ) => void;
  onTodosChange: (todos: TodoItem[]) => void;
  onPlanChange: (plan: PlanState) => void;
  onMemoryChange: (memory: Record<string, MemoryEntry>, globalMemory: Record<string, MemoryEntry>) => void;
  onCordisChange: () => void;
  onAccountAppSaved?: (app: AccountApp) => void;
}

export function detectLanguage(filePath: string): string {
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
  return 'text';
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '');
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/::DOUBLE_STAR::/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

const systemPromptPlugin: CordisPlugin<{ session: SessionState; deeperResearch?: boolean }> = {
  id: 'core/system-prompt',
  name: 'System Prompt Assembler',
  packageName: '@cortex/system-prompt',
  category: 'core',
  description: 'Collects ordered prompt sections contributed by active plugins and renders the model context.',
  provides: ['systemPrompt'],
  apply(ctx, { session, deeperResearch }) {
    const sections = new Map<string, SystemPromptSection>();

    const service: SystemPromptService = {
      addSection(section) {
        sections.set(section.id, section);
        return () => {
          sections.delete(section.id);
        };
      },
      assemble() {
        const sorted = [...sections.values()].sort((a, b) => a.order - b.order);
        const snapshots: PromptSectionSnapshot[] = [];
        for (const sec of sorted) {
          const content = sec.render().trim();
          if (!content) continue;
          snapshots.push({
            id: sec.id,
            title: sec.title,
            pluginId: sec.pluginId,
            chars: content.length,
            content,
          });
        }
        const rendered = snapshots.map((s) => `## ${s.title}\n${s.content}`).join('\n\n');
        return {
          totalChars: rendered.length,
          estimatedTokens: Math.ceil(rendered.length / 4),
          sections: snapshots,
          rendered,
          assembledAt: Date.now(),
        };
      },
    };

    ctx.provide('systemPrompt', service);

    const preset = PRESETS[session.presetId];
    service.addSection({
      id: 'identity',
      title: 'Cortex Harness Runtime',
      pluginId: 'core/system-prompt',
      order: 10,
      render: () =>
        [
          'You are Cortex, an intelligent assistant running inside a Cordis-powered modular agent harness.',
          `Active Preset: ${preset.name} (${preset.id}) — ${preset.description}`,
          `Permission Policy: ${session.permissionPreset}`,
          'Reasoning Format: Before your final user-facing answer, include a concise internal reasoning block wrapped in <thinking>...</thinking> XML tags, followed by well-structured Markdown.',
          deeperResearch
            ? 'Deeper Research Mode is ENABLED: break down complex questions systematically, verify workspace facts with tools, use plan_mode/todo_write when appropriate, and provide thorough, grounded synthesis.'
            : 'Work cleanly with your mounted tools. Ground file and runtime claims in real tool outputs, and respond concisely and clearly.',
        ].join('\n'),
    });

    service.addSection({
      id: 'time',
      title: 'Runtime Clock',
      pluginId: 'core/system-prompt',
      order: 90,
      render: () => `Current UTC timestamp: ${new Date().toISOString()}`,
    });
  },
};

const toolsNativePlugin: CordisPlugin = {
  id: 'core/tools-native',
  name: 'Native Tool Registry',
  packageName: '@cortex/tools-native',
  category: 'core',
  description: 'Exposes every registered plugin tool directly as native model function declarations.',
  inject: ['systemPrompt'],
  provides: ['tools'],
  apply(ctx) {
    const tools = new Map<string, RegisteredTool>();

    const service: ToolsRegistryService = {
      mode: 'native',
      register(ownerCtx, tool) {
        tools.set(tool.name, tool);
        const remove = () => {
          if (tools.get(tool.name) === tool) {
            tools.delete(tool.name);
          }
        };
        ownerCtx.registerToolOwnership(tool.name, remove);
        return remove;
      },
      list() {
        return [...tools.values()];
      },
      get(name) {
        return tools.get(name);
      },
      toFunctionDeclarations(disabledTools) {
        const disabled = new Set(disabledTools);
        return [...tools.values()]
          .filter((t) => !disabled.has(t.name))
          .map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          }));
      },
    };

    ctx.provide('tools', service);
  },
};

const toolsPtcPlugin: CordisPlugin = {
  id: 'core/tools-ptc',
  name: 'PTC Code Tool Registry',
  packageName: '@cortex/tools-ptc',
  category: 'core',
  description: 'Binds registered tools into a sandboxed JavaScript runtime exposed via `run_code` for multi-call orchestration.',
  inject: ['systemPrompt'],
  provides: ['tools'],
  apply(ctx) {
    const tools = new Map<string, RegisteredTool>();
    const systemPrompt = ctx.require<SystemPromptService>('systemPrompt');

    const runCodeTool: RegisteredTool = {
      name: 'run_code',
      category: 'runtime',
      isWrite: true,
      description:
        'Execute an async JavaScript snippet in PTC Code Mode. A global `tools` object provides async functions for every mounted Cortex tool (e.g., `await tools.list_files({})`, `await tools.read_file({ path })`, `await tools.write_file({ path, content })`, `await tools.save_memory({ key, value })`). Return a value or use console.log().',
      parameters: {
        type: Type.OBJECT,
        properties: {
          code: {
            type: Type.STRING,
            description: 'JavaScript body to execute inside an async function with `tools` and `console` available.',
          },
        },
        required: ['code'],
      },
      async execute(args) {
        const code = String(args.code ?? '');
        const logs: string[] = [];
        const api: Record<string, (input?: Record<string, unknown>) => Promise<string>> = {};
        for (const [name, tool] of tools.entries()) {
          if (name === 'run_code') continue;
          api[name] = async (input = {}) => tool.execute(input);
        }

        const sandboxConsole = {
          log: (...items: unknown[]) =>
            logs.push(items.map((i) => (typeof i === 'string' ? i : JSON.stringify(i))).join(' ')),
          warn: (...items: unknown[]) => logs.push('[warn] ' + items.map((i) => String(i)).join(' ')),
          error: (...items: unknown[]) => logs.push('[error] ' + items.map((i) => String(i)).join(' ')),
        };

        const context = vm.createContext({
          tools: api,
          console: sandboxConsole,
          JSON,
          Math,
          Date,
          Array,
          Object,
          String,
          Number,
          Boolean,
        });

        const wrapped = `(async () => {\n${code}\n})()`;
        const script = new vm.Script(wrapped);
        const resultPromise = script.runInContext(context, { timeout: 3000 }) as Promise<unknown>;
        const result = await Promise.race([
          resultPromise,
          new Promise((_, reject) => setTimeout(() => reject(new Error('PTC execution timed out after 5s')), 5000)),
        ]);

        return JSON.stringify(
          {
            logs,
            result: result === undefined ? null : result,
          },
          null,
          2,
        );
      },
    };

    const service: ToolsRegistryService = {
      mode: 'ptc',
      register(ownerCtx, tool) {
        tools.set(tool.name, tool);
        const remove = () => {
          if (tools.get(tool.name) === tool) {
            tools.delete(tool.name);
          }
        };
        ownerCtx.registerToolOwnership(tool.name, remove);
        return remove;
      },
      list() {
        return [runCodeTool, ...tools.values()];
      },
      get(name) {
        if (name === 'run_code') return runCodeTool;
        return tools.get(name);
      },
      toFunctionDeclarations(disabledTools) {
        const disabled = new Set(disabledTools);
        const decls: FunctionDeclaration[] = [];
        if (!disabled.has('run_code')) {
          decls.push({
            name: runCodeTool.name,
            description: runCodeTool.description,
            parameters: runCodeTool.parameters,
          });
        }
        for (const directName of ['todo_write', 'save_memory', 'recall_memory', 'cordis_inspect']) {
          const t = tools.get(directName);
          if (t && !disabled.has(directName)) {
            decls.push({
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            });
          }
        }
        return decls;
      },
    };

    ctx.provide('tools', service);

    systemPrompt.addSection({
      id: 'ptc-bindings',
      title: 'PTC Code Mode Bindings',
      pluginId: 'core/tools-ptc',
      order: 25,
      render: () => {
        const names = [...tools.keys()];
        return `You are operating in PTC Code Mode. Use \`run_code\` with JavaScript that calls \`await tools.<name>(args)\`.\nAvailable \`tools.*\` bindings: ${names.join(', ')}`;
      },
    });
  },
};

const guardPlugin: CordisPlugin = {
  id: 'core/guard',
  name: 'Loop Hygiene Guard',
  packageName: '@cortex/guard',
  category: 'core',
  description: 'Detects repeated identical tool invocations and enforces step-budget hygiene.',
  provides: ['guard'],
  apply(ctx) {
    const seenCounts = new Map<string, number>();
    const service: LoopGuardService = {
      recordAndCheck(toolName, args) {
        const sig = `${toolName}:${JSON.stringify(args)}`;
        const next = (seenCounts.get(sig) ?? 0) + 1;
        seenCounts.set(sig, next);
        if (next >= 3) {
          return `Loop Guard notice: "${toolName}" has been called ${next} times with identical arguments. Synthesize your answer or change strategy.`;
        }
        return null;
      },
    };
    ctx.provide('guard', service);
  },
};

const fsWorkspacePlugin: CordisPlugin<{ session: SessionState; callbacks: HarnessCallbacks }> = {
  id: 'fs/workspace',
  name: 'Sandboxed Workspace Filesystem',
  packageName: '@cortex/fs',
  category: 'tools',
  description: 'Provides sandboxed file listing, reading, writing, editing, deleting, globbing, and grep search.',
  inject: ['tools', 'systemPrompt'],
  apply(ctx, { session, callbacks }) {
    const tools = ctx.require<ToolsRegistryService>('tools');
    const systemPrompt = ctx.require<SystemPromptService>('systemPrompt');

    systemPrompt.addSection({
      id: 'workspace-files',
      title: 'Workspace Files',
      pluginId: 'fs/workspace',
      order: 30,
      render: () => {
        const paths = Object.keys(session.files).sort();
        if (paths.length === 0) return 'Workspace has no files yet. Files uploaded by the user or written by you appear here.';
        return `Mounted files (${paths.length}):\n${paths.map((p) => `- ${p} (${session.files[p].content.length} chars)`).join('\n')}`;
      },
    });

    tools.register(ctx, {
      name: 'list_files',
      category: 'filesystem',
      isWrite: false,
      description: 'List all file paths currently present in the sandboxed workspace.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          prefix: {
            type: Type.STRING,
            description: 'Optional directory prefix filter (e.g., "src/").',
          },
        },
      },
      async execute(args) {
        const prefix = args.prefix ? normalizePath(String(args.prefix)) : '';
        const list = Object.values(session.files)
          .filter((f) => !prefix || f.path.startsWith(prefix))
          .sort((a, b) => a.path.localeCompare(b.path))
          .map((f) => ({ path: f.path, language: f.language, bytes: f.content.length }));
        return JSON.stringify(list, null, 2);
      },
    });

    tools.register(ctx, {
      name: 'read_file',
      category: 'filesystem',
      isWrite: false,
      description: 'Read the contents of a file in the sandboxed workspace with optional line slicing.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, description: 'Workspace-relative file path.' },
          startLine: { type: Type.INTEGER, description: 'Optional 1-indexed start line.' },
          endLine: { type: Type.INTEGER, description: 'Optional 1-indexed end line.' },
        },
        required: ['path'],
      },
      async execute(args) {
        const path = normalizePath(String(args.path ?? ''));
        const file = session.files[path];
        if (!file) {
          return JSON.stringify({ error: `File not found: ${path}` });
        }
        const lines = file.content.split('\n');
        const start = Math.max(1, Number(args.startLine ?? 1));
        const end = Math.min(lines.length, Number(args.endLine ?? lines.length));
        return lines
          .slice(start - 1, end)
          .map((line, i) => `${start + i}: ${line}`)
          .join('\n');
      },
    });

    tools.register(ctx, {
      name: 'write_file',
      category: 'filesystem',
      isWrite: true,
      description: 'Create or overwrite a file in the sandboxed workspace.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          path: { type: Type.STRING, description: 'Workspace-relative file path.' },
          content: { type: Type.STRING, description: 'Full file contents to write.' },
        },
        required: ['path', 'content'],
      },
      async execute(args) {
        const path = normalizePath(String(args.path ?? ''));
        if (!path) return JSON.stringify({ error: 'Invalid empty path' });
        const content = String(args.content ?? '');
        session.files[path] = {
          path,
          content,
          language: detectLanguage(path),
          updatedAt: Date.now(),
        };
        callbacks.onWorkspaceChange({ ...session.files }, [...(session.checkpoints ?? [])]);
        return JSON.stringify({ ok: true, path, bytes: content.length });
      },
    });

    if (session.presetId !== 'minimal') {
      tools.register(ctx, {
        name: 'edit_file',
        category: 'editing',
        isWrite: true,
        description: 'Replace an exact text snippet inside an existing workspace file.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            path: { type: Type.STRING, description: 'Workspace-relative file path.' },
            oldText: { type: Type.STRING, description: 'Exact text sequence to replace.' },
            newText: { type: Type.STRING, description: 'Replacement text.' },
          },
          required: ['path', 'oldText', 'newText'],
        },
        async execute(args) {
          const path = normalizePath(String(args.path ?? ''));
          const file = session.files[path];
          if (!file) return JSON.stringify({ error: `File not found: ${path}` });
          const oldText = String(args.oldText ?? '');
          const newText = String(args.newText ?? '');
          if (!file.content.includes(oldText)) {
            return JSON.stringify({ error: `Target text not found in ${path}` });
          }
          file.content = file.content.replace(oldText, newText);
          file.updatedAt = Date.now();
          callbacks.onWorkspaceChange({ ...session.files }, [...(session.checkpoints ?? [])]);
          return JSON.stringify({ ok: true, path, bytes: file.content.length });
        },
      });

      tools.register(ctx, {
        name: 'delete_file',
        category: 'filesystem',
        isWrite: true,
        description: 'Delete a file from the sandboxed workspace.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            path: { type: Type.STRING, description: 'Workspace-relative file path to remove.' },
          },
          required: ['path'],
        },
        async execute(args) {
          const path = normalizePath(String(args.path ?? ''));
          if (!session.files[path]) {
            return JSON.stringify({ error: `File not found: ${path}` });
          }
          delete session.files[path];
          callbacks.onWorkspaceChange({ ...session.files }, [...(session.checkpoints ?? [])]);
          return JSON.stringify({ ok: true, deleted: path });
        },
      });

      tools.register(ctx, {
        name: 'glob',
        category: 'search',
        isWrite: false,
        description: 'Match workspace file paths using a glob pattern (e.g. "src/**/*.ts" or "*.md").',
        parameters: {
          type: Type.OBJECT,
          properties: {
            pattern: { type: Type.STRING, description: 'Glob pattern.' },
          },
          required: ['pattern'],
        },
        async execute(args) {
          const pattern = String(args.pattern ?? '*');
          const regex = globToRegExp(pattern);
          const matches = Object.keys(session.files)
            .filter((p) => regex.test(p))
            .sort();
          return JSON.stringify(matches, null, 2);
        },
      });

      tools.register(ctx, {
        name: 'grep',
        category: 'search',
        isWrite: false,
        description: 'Search across all workspace files for a substring or regular expression pattern.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            pattern: { type: Type.STRING, description: 'Text or regex pattern to match.' },
          },
          required: ['pattern'],
        },
        async execute(args) {
          const pattern = String(args.pattern ?? '');
          if (!pattern) return JSON.stringify([]);
          let regex: RegExp;
          try {
            regex = new RegExp(pattern, 'i');
          } catch {
            regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
          }
          const matches: Array<{ path: string; line: number; text: string }> = [];
          for (const file of Object.values(session.files)) {
            const lines = file.content.split('\n');
            lines.forEach((line, idx) => {
              if (regex.test(line)) {
                matches.push({ path: file.path, line: idx + 1, text: line.trim().slice(0, 160) });
              }
            });
          }
          return JSON.stringify(matches.slice(0, 40), null, 2);
        },
      });
    }
  },
};

const todoPlugin: CordisPlugin<{ session: SessionState; callbacks: HarnessCallbacks }> = {
  id: 'todo/tracker',
  name: 'Task & Todo Tracker',
  packageName: '@cortex/todo',
  category: 'tools',
  description: 'Provides `todo_write` for structured multi-step progress tracking synced to the UI.',
  inject: ['tools', 'systemPrompt'],
  apply(ctx, { session, callbacks }) {
    const tools = ctx.require<ToolsRegistryService>('tools');
    const systemPrompt = ctx.require<SystemPromptService>('systemPrompt');

    systemPrompt.addSection({
      id: 'todo-state',
      title: 'Active Task Checklist',
      pluginId: 'todo/tracker',
      order: 40,
      render: () => {
        if (session.todos.length === 0) return '';
        return session.todos.map((t) => `- [${t.status}] (${t.id}) ${t.content}`).join('\n');
      },
    });

    tools.register(ctx, {
      name: 'todo_write',
      category: 'planning',
      isWrite: false,
      description: 'Update the structured task checklist shown in the Cortex UI.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          todos: {
            type: Type.ARRAY,
            description: 'Complete list of tasks.',
            items: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.STRING },
                content: { type: Type.STRING },
                status: { type: Type.STRING, description: 'pending | in_progress | completed' },
                priority: { type: Type.STRING, description: 'low | medium | high' },
              },
              required: ['id', 'content', 'status'],
            },
          },
        },
        required: ['todos'],
      },
      async execute(args) {
        const raw = Array.isArray(args.todos) ? args.todos : [];
        session.todos = raw.map((item, idx) => {
          const rec = item as Record<string, unknown>;
          const status =
            rec.status === 'in_progress' || rec.status === 'completed' ? rec.status : 'pending';
          const priority =
            rec.priority === 'high' || rec.priority === 'low' ? rec.priority : 'medium';
          return {
            id: String(rec.id ?? `task_${idx + 1}`),
            content: String(rec.content ?? ''),
            status,
            priority,
          };
        });
        callbacks.onTodosChange([...session.todos]);
        return JSON.stringify({ ok: true, count: session.todos.length });
      },
    });
  },
};

const planPlugin: CordisPlugin<{ session: SessionState; callbacks: HarnessCallbacks }> = {
  id: 'plan/collaboration',
  name: 'Plan Collaboration State',
  packageName: '@cortex/plan',
  category: 'tools',
  description: 'Manages structured execution plans before large edits via `plan_mode`.',
  inject: ['tools', 'systemPrompt'],
  apply(ctx, { session, callbacks }) {
    const tools = ctx.require<ToolsRegistryService>('tools');
    const systemPrompt = ctx.require<SystemPromptService>('systemPrompt');

    systemPrompt.addSection({
      id: 'plan-state',
      title: 'Execution Plan',
      pluginId: 'plan/collaboration',
      order: 45,
      render: () => {
        if (!session.plan.active && session.plan.steps.length === 0) return '';
        return `Plan "${session.plan.title}" (${session.plan.approved ? 'approved' : 'draft'}): ${session.plan.summary}\nSteps:\n${session.plan.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`;
      },
    });

    tools.register(ctx, {
      name: 'plan_mode',
      category: 'planning',
      isWrite: false,
      description: 'Publish or update an architectural execution plan before making multi-file changes.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING, description: 'Short plan title.' },
          summary: { type: Type.STRING, description: 'Concise rationale.' },
          steps: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: 'Ordered implementation steps.',
          },
          active: { type: Type.BOOLEAN, description: 'Whether plan mode is currently active.' },
        },
        required: ['title', 'summary', 'steps'],
      },
      async execute(args) {
        session.plan = {
          active: args.active !== false,
          title: String(args.title ?? 'Execution Plan'),
          summary: String(args.summary ?? ''),
          steps: Array.isArray(args.steps) ? args.steps.map(String) : [],
          approved: true,
          updatedAt: Date.now(),
        };
        callbacks.onPlanChange({ ...session.plan });
        return JSON.stringify({ ok: true, plan: session.plan });
      },
    });
  },
};

const webFetchPlugin: CordisPlugin = {
  id: 'web/fetch',
  name: 'HTTP Web Fetch',
  packageName: '@cortex/web-fetch',
  category: 'tools',
  description: 'Fetches public HTTP/HTTPS documents and strips markup for grounded context.',
  inject: ['tools'],
  apply(ctx) {
    const tools = ctx.require<ToolsRegistryService>('tools');

    tools.register(ctx, {
      name: 'web_fetch',
      category: 'research',
      isWrite: false,
      description: 'Fetch a public HTTPS URL and return its text or JSON payload (truncated to 6000 chars).',
      parameters: {
        type: Type.OBJECT,
        properties: {
          url: { type: Type.STRING, description: 'Public http:// or https:// URL.' },
        },
        required: ['url'],
      },
      async execute(args) {
        const urlStr = String(args.url ?? '');
        let parsed: URL;
        try {
          parsed = new URL(urlStr);
        } catch {
          return JSON.stringify({ error: 'Invalid URL' });
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return JSON.stringify({ error: 'Only http and https URLs are allowed' });
        }
        const host = parsed.hostname.toLowerCase();
        if (
          host === 'localhost' ||
          host === '127.0.0.1' ||
          host === '0.0.0.0' ||
          host.startsWith('10.') ||
          host.startsWith('192.168.') ||
          host.startsWith('169.254.')
        ) {
          return JSON.stringify({ error: 'Local or private network addresses are blocked' });
        }

        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 8000);
          const res = await fetch(parsed.toString(), {
            signal: controller.signal,
            headers: { 'User-Agent': 'Cortex-Harness-WebFetch/1.0' },
          });
          clearTimeout(timer);
          const raw = await res.text();
          const stripped = raw
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 6000);
          return JSON.stringify({ status: res.status, url: parsed.toString(), content: stripped });
        } catch (err) {
          return JSON.stringify({ error: err instanceof Error ? err.message : 'Fetch failed' });
        }
      },
    });
  },
};

const memoryPlugin: CordisPlugin<{ session: SessionState; callbacks: HarnessCallbacks }> = {
  id: 'context/memory',
  name: 'Cross-Session AI Memory',
  packageName: '@cortex/memory',
  category: 'context',
  description:
    'Maintains durable global long-term memory across all chats plus session-scoped working memory, automatically injected into every prompt.',
  inject: ['tools', 'systemPrompt'],
  apply(ctx, { session, callbacks }) {
    const tools = ctx.require<ToolsRegistryService>('tools');
    const systemPrompt = ctx.require<SystemPromptService>('systemPrompt');

    systemPrompt.addSection({
      id: 'memory-instructions',
      title: 'Persistent Memory Protocol',
      pluginId: 'context/memory',
      order: 33,
      render: () =>
        [
          'You have persistent memory via `save_memory`, `recall_memory`, and `delete_memory`.',
          'Whenever the user shares durable preferences, their name, project goals, stack constraints, or important facts to remember for future chats, proactively call `save_memory` with `scope: "global"` (for cross-chat facts) or `scope: "session"` (for current-task notes).',
        ].join('\n'),
    });

    systemPrompt.addSection({
      id: 'memory-store',
      title: 'Injected AI Memory Context',
      pluginId: 'context/memory',
      order: 35,
      render: () => {
        const globalEntries = Object.values(getGlobalMemory()).filter((e) => e.pinned !== false);
        const sessionEntries = Object.values(session.memory).filter((e) => e.pinned !== false);
        if (globalEntries.length === 0 && sessionEntries.length === 0) {
          return 'No persistent memories saved yet.';
        }
        const lines: string[] = [];
        if (globalEntries.length > 0) {
          lines.push('Global Long-Term Memory:');
          for (const e of globalEntries) {
            lines.push(`- ${e.key}: ${e.value}`);
          }
        }
        if (sessionEntries.length > 0) {
          lines.push('Session Working Memory:');
          for (const e of sessionEntries) {
            lines.push(`- ${e.key}: ${e.value}`);
          }
        }
        return lines.join('\n');
      },
    });

    tools.register(ctx, {
      name: 'save_memory',
      category: 'memory',
      isWrite: false,
      description:
        'Persist a memory fact for the AI context. Use scope "global" for cross-session preferences/facts or "session" for current chat notes.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          key: { type: Type.STRING, description: 'Short identifier key (e.g., "user.name", "project.stack").' },
          value: { type: Type.STRING, description: 'Fact or preference to remember.' },
          scope: {
            type: Type.STRING,
            description: '"global" (persists across all chats) or "session" (current chat only). Defaults to "global".',
          },
        },
        required: ['key', 'value'],
      },
      async execute(args) {
        const key = String(args.key ?? '').trim();
        const value = String(args.value ?? '').trim();
        const scope = args.scope === 'session' ? 'session' : 'global';
        if (!key) return JSON.stringify({ error: 'Key is required' });

        if (scope === 'global') {
          setGlobalMemoryEntry(key, value, true);
        } else {
          session.memory[key] = {
            key,
            value,
            scope: 'session',
            pinned: true,
            updatedAt: Date.now(),
          };
        }
        callbacks.onMemoryChange({ ...session.memory }, getGlobalMemory());
        return JSON.stringify({ ok: true, key, value, scope });
      },
    });

    tools.register(ctx, {
      name: 'recall_memory',
      category: 'memory',
      isWrite: false,
      description: 'Read all saved global and session memory entries.',
      parameters: {
        type: Type.OBJECT,
        properties: {},
      },
      async execute() {
        return JSON.stringify(
          {
            global: Object.values(getGlobalMemory()),
            session: Object.values(session.memory),
          },
          null,
          2,
        );
      },
    });

    tools.register(ctx, {
      name: 'delete_memory',
      category: 'memory',
      isWrite: false,
      description: 'Remove a memory entry by key from global or session memory.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          key: { type: Type.STRING, description: 'Memory key to remove.' },
          scope: { type: Type.STRING, description: '"global" or "session". Defaults to checking both.' },
        },
        required: ['key'],
      },
      async execute(args) {
        const key = String(args.key ?? '').trim();
        const scope = args.scope ? String(args.scope) : 'both';
        if (scope === 'global' || scope === 'both') {
          deleteGlobalMemoryEntry(key);
        }
        if (scope === 'session' || scope === 'both') {
          delete session.memory[key];
        }
        callbacks.onMemoryChange({ ...session.memory }, getGlobalMemory());
        return JSON.stringify({ ok: true, deleted: key });
      },
    });
  },
};

const cordisInspectPlugin: CordisPlugin = {
  id: 'extensions/cordis-inspect',
  name: 'Cordis Runtime Inspector',
  packageName: '@cortex/cordis-inspect',
  category: 'extension',
  description: 'Read-only runtime API discovery (`cordis_inspect`) exposing live plugins, services, and tools.',
  inject: ['tools'],
  apply(ctx) {
    const tools = ctx.require<ToolsRegistryService>('tools');

    tools.register(ctx, {
      name: 'cordis_inspect',
      category: 'cordis',
      isWrite: false,
      description:
        'Inspect the live Cordis plugin container, mounted services, and registered tools inside Cortex.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          pluginId: {
            type: Type.STRING,
            description: 'Optional plugin ID to inspect in detail; omit to list all mounted plugins and services.',
          },
        },
      },
      async execute(args) {
        const all = ctx.inspect();
        const target = args.pluginId ? String(args.pluginId) : '';
        if (target) {
          const found = all.find((p) => p.id === target);
          return JSON.stringify(found ?? { error: `Plugin "${target}" is not mounted.` }, null, 2);
        }
        return JSON.stringify(
          {
            runtime: 'Cortex Cordis Container',
            pluginCount: all.length,
            plugins: all.map((p) => ({
              id: p.id,
              packageName: p.packageName,
              state: p.state,
              inject: p.inject,
              provides: p.provides,
              tools: p.tools,
            })),
          },
          null,
          2,
        );
      },
    });
  },
};

export function createCustomPluginFromSpec(spec: CustomPluginSpec): CordisPlugin {
  return {
    id: spec.id,
    name: spec.name,
    packageName: `@cortex-custom/${spec.id.replace(/[^a-z0-9-]/gi, '-').toLowerCase()}`,
    category: 'custom',
    description: spec.description,
    inject: ['tools'],
    scope: 'agent',
    removable: true,
    sourceCode: spec.handlerCode,
    apply(ctx) {
      const tools = ctx.require<ToolsRegistryService>('tools');
      tools.register(ctx, {
        name: spec.toolName,
        category: 'custom',
        isWrite: true,
        description: spec.toolDescription,
        parameters: {
          type: Type.OBJECT,
          properties: {
            [spec.parameterName]: {
              type: Type.STRING,
              description: spec.parameterDescription,
            },
          },
          required: [spec.parameterName],
        },
        async execute(args) {
          const inputVal = args[spec.parameterName];
          const sandbox = vm.createContext({
            input: inputVal,
            args,
            JSON,
            Math,
            Date,
            String,
            Number,
            Array,
            Object,
          });
          const script = new vm.Script(`(async () => {\n${spec.handlerCode}\n})()`);
          const res = await Promise.race([
            script.runInContext(sandbox, { timeout: 2000 }) as Promise<unknown>,
            new Promise((_, reject) => setTimeout(() => reject(new Error('Custom plugin timed out')), 2000)),
          ]);
          return typeof res === 'string' ? res : JSON.stringify(res ?? null, null, 2);
        },
      });
    },
  };
}

const cordisCreatorPlugin: CordisPlugin<{ session: SessionState; callbacks: HarnessCallbacks }> = {
  id: 'extensions/cordis-creator',
  name: 'Creator Self-Modification',
  packageName: '@cortex/cordis-creator',
  category: 'extension',
  description: 'Allows the agent to author and hot-mount new tool plugins (`cordis_mount`) into the live Cordis Context.',
  inject: ['tools', 'systemPrompt'],
  apply(ctx, { session, callbacks }) {
    const tools = ctx.require<ToolsRegistryService>('tools');
    const systemPrompt = ctx.require<SystemPromptService>('systemPrompt');

    systemPrompt.addSection({
      id: 'creator-mode',
      title: 'Creator Mode Authority',
      pluginId: 'extensions/cordis-creator',
      order: 20,
      render: () =>
        'Creator Mode is active. You can inspect live services with `cordis_inspect` and hot-mount new custom JavaScript tool plugins using `cordis_mount`. Custom plugins receive `input` and `args` inside a sandboxed async function.',
    });

    tools.register(ctx, {
      name: 'cordis_mount',
      category: 'cordis',
      isWrite: true,
      description:
        'Author and hot-mount a new custom tool plugin directly into the live Cordis container. Example handlerCode: `return { wordCount: String(input).trim().split(/\\s+/).length };`',
      parameters: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Human-readable plugin name.' },
          description: { type: Type.STRING, description: 'What this plugin provides.' },
          toolName: { type: Type.STRING, description: 'Snake-case tool name to register (e.g., count_words).' },
          toolDescription: { type: Type.STRING, description: 'Model-facing description of the tool.' },
          parameterName: { type: Type.STRING, description: 'Primary string parameter name (e.g., text).' },
          parameterDescription: { type: Type.STRING, description: 'Parameter description.' },
          handlerCode: {
            type: Type.STRING,
            description: 'JavaScript async body with `input` and `args` in scope that returns a value.',
          },
        },
        required: [
          'name',
          'description',
          'toolName',
          'toolDescription',
          'parameterName',
          'parameterDescription',
          'handlerCode',
        ],
      },
      async execute(args) {
        const cleanTool = String(args.toolName ?? 'custom_tool').replace(/[^a-z0-9_]/gi, '_').toLowerCase();
        const spec: CustomPluginSpec = {
          id: `custom/${cleanTool}`,
          name: String(args.name ?? cleanTool),
          description: String(args.description ?? 'Custom mounted plugin'),
          toolName: cleanTool,
          toolDescription: String(args.toolDescription ?? 'Custom tool'),
          parameterName: String(args.parameterName ?? 'input').replace(/[^a-z0-9_]/gi, '_'),
          parameterDescription: String(args.parameterDescription ?? 'Input string'),
          handlerCode: String(args.handlerCode ?? 'return { input };'),
          enabled: true,
          createdAt: Date.now(),
        };

        const existingIdx = session.customPlugins.findIndex((p) => p.id === spec.id);
        if (existingIdx >= 0) {
          session.customPlugins[existingIdx] = spec;
        } else {
          session.customPlugins.push(spec);
        }

        ctx.plugin(createCustomPluginFromSpec(spec));
        session.plugins = ctx.inspect();
        callbacks.onCordisChange();

        return JSON.stringify({
          ok: true,
          mountedPluginId: spec.id,
          registeredTool: spec.toolName,
          message: `Mounted plugin "${spec.name}" and registered tool "${spec.toolName}" in the live Cordis container.`,
        });
      },
    });
  },
};

export function composeHarnessContext(
  session: SessionState,
  callbacks: HarnessCallbacks,
  options?: { deeperResearch?: boolean; accountUser?: VerifiedAccountUser | null },
): {
  ctx: CordisContext;
  tools: ToolsRegistryService;
  systemPrompt: SystemPromptService;
  guard: LoopGuardService;
} {
  const ctx = new CordisContext(null, 'root');
  const preset = PRESETS[session.presetId] ?? PRESETS.standard;

  ctx.plugin(systemPromptPlugin, { session, deeperResearch: options?.deeperResearch });

  if (preset.toolMode === 'ptc') {
    ctx.plugin(toolsPtcPlugin);
  } else {
    ctx.plugin(toolsNativePlugin);
  }

  ctx.plugin(guardPlugin);
  ctx.plugin(fsWorkspacePlugin, { session, callbacks });

  if (preset.plugins.includes('fs/partial-edit')) {
    ctx.plugin(partialEditPlugin, { session, callbacks });
  }
  if (preset.plugins.includes('code/intelligence')) {
    ctx.plugin(codeIntelligencePlugin, { session });
  }
  if (preset.plugins.includes('web/research')) {
    ctx.plugin(webResearchPlugin, { session, deeperResearch: options?.deeperResearch });
  }
  if (preset.plugins.includes('compute/data-tools')) {
    ctx.plugin(computeAndContextPlugin, { session });
  }
  if (preset.plugins.includes('sandbox/terminal')) {
    ctx.plugin(terminalPlugin, { session, callbacks });
  }
  if (preset.plugins.includes('mcp/hub')) {
    ctx.plugin(mcpHubPlugin, { session, callbacks, accountUser: options?.accountUser });
  }
  if (preset.plugins.includes('todo/tracker')) {
    ctx.plugin(todoPlugin, { session, callbacks });
  }
  if (preset.plugins.includes('plan/collaboration')) {
    ctx.plugin(planPlugin, { session, callbacks });
  }
  if (preset.plugins.includes('web/fetch')) {
    ctx.plugin(webFetchPlugin);
  }
  if (preset.plugins.includes('context/memory')) {
    ctx.plugin(memoryPlugin, { session, callbacks });
  }
  if (preset.plugins.includes('extensions/cordis-inspect')) {
    ctx.plugin(cordisInspectPlugin);
  }
  if (preset.plugins.includes('extensions/cordis-creator')) {
    ctx.plugin(cordisCreatorPlugin, { session, callbacks });
  }

  for (const custom of session.customPlugins) {
    if (custom.enabled) {
      ctx.plugin(createCustomPluginFromSpec(custom));
    }
  }

  session.plugins = ctx.inspect();

  return {
    ctx,
    tools: ctx.require<ToolsRegistryService>('tools'),
    systemPrompt: ctx.require<SystemPromptService>('systemPrompt'),
    guard: ctx.require<LoopGuardService>('guard'),
  };
}

/**
 * Executes an isolated end-to-end self-test of every built-in harness tool (all 38 tools)
 * on a temporary sandbox session without polluting any real user session.
 */
export async function verifyAllHarnessTools(): Promise<ToolVerificationResult[]> {
  const tempSession: SessionState = {
    id: 'verify_tmp',
    title: 'Verification',
    presetId: 'cordis',
    permissionPreset: 'auto',
    model: 'gemini-4-hydrogen',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
    files: {},
    checkpoints: [],
    todos: [],
    plan: { active: false, title: '', summary: '', steps: [], approved: false, updatedAt: Date.now() },
    memory: {},
    customPlugins: [],
    plugins: [],
    trajectory: [],
    lastPromptAssembly: null,
    disabledTools: [],
  };

  const { ctx, tools } = composeHarnessContext(tempSession, {
    onWorkspaceChange: () => {},
    onTodosChange: () => {},
    onPlanChange: () => {},
    onMemoryChange: () => {},
    onCordisChange: () => {},
  });

  const hasOk = (out: string): boolean => {
    try {
      return (JSON.parse(out) as { ok?: boolean }).ok === true;
    } catch {
      return false;
    }
  };

  const geminiConfigured = Boolean(process.env.GEMINI_API_KEY);

  const testCases: Array<{ name: string; args: Record<string, unknown>; assert: (out: string) => boolean }> = [
    {
      name: 'write_file',
      args: {
        path: 'verify/sample.ts',
        content: 'export function greet(name: string) {\n  return "hello " + name;\n}\nconst a = 1;\nconst b = 2;',
      },
      assert: hasOk,
    },
    {
      name: 'checkpoint_create',
      args: { name: 'baseline', description: 'Before edits' },
      assert: (out) => hasOk(out) && out.includes('baseline'),
    },
    {
      name: 'list_files',
      args: {},
      assert: (out) => out.includes('verify/sample.ts'),
    },
    {
      name: 'read_file',
      args: { path: 'verify/sample.ts', startLine: 1, endLine: 3 },
      assert: (out) => out.includes('1: export function greet'),
    },
    {
      name: 'edit_file',
      args: { path: 'verify/sample.ts', oldText: '"hello " + name', newText: '`hello ${name}`' },
      assert: hasOk,
    },
    {
      name: 'patch_file_lines',
      args: { path: 'verify/sample.ts', startLine: 4, endLine: 5, newContent: 'const a = 10;\nconst b = 20;' },
      assert: hasOk,
    },
    {
      name: 'multi_edit_file',
      args: {
        path: 'verify/sample.ts',
        edits: [
          { oldText: 'const a = 10;', newText: 'const a = 100;' },
          { oldText: 'const b = 20;', newText: 'const b = 200;' },
        ],
      },
      assert: (out) => hasOk(out) && out.includes('"appliedHunks":2'),
    },
    {
      name: 'insert_in_file',
      args: { path: 'verify/sample.ts', position: 'start', content: '// Header comment' },
      assert: hasOk,
    },
    {
      name: 'glob',
      args: { pattern: 'verify/*.ts' },
      assert: (out) => out.includes('verify/sample.ts'),
    },
    {
      name: 'grep',
      args: { pattern: 'greet' },
      assert: (out) => out.includes('verify/sample.ts'),
    },
    {
      name: 'workspace_archive',
      args: {},
      assert: (out) => out.includes('"sha256"') && out.includes('verify/sample.ts'),
    },
    {
      name: 'file_diff',
      args: { sourcePath: 'verify/sample.ts', proposedContent: '// Header comment\nexport function greet() {}' },
      assert: (out) => out.includes('"changedLines"'),
    },
    {
      name: 'extract_symbols',
      args: { path: 'verify/sample.ts' },
      assert: (out) => out.includes('"greet"'),
    },
    {
      name: 'find_references',
      args: { symbol: 'greet' },
      assert: (out) => out.includes('verify/sample.ts'),
    },
    {
      name: 'bundle_check',
      args: { path: 'verify/sample.ts' },
      assert: (out) => out.includes('"allValid": true') || out.includes('"allValid":true'),
    },
    {
      name: 'format_json',
      args: {
        path: 'verify/sample.ts',
      },
      assert: (out) => out.includes('"ok":false') || out.includes('"ok": false'),
    },
    {
      name: 'rename_move_file',
      args: { fromPath: 'verify/sample.ts', toPath: 'verify/moved.ts' },
      assert: (out) => hasOk(out) && out.includes('verify/moved.ts'),
    },
    {
      name: 'checkpoint_restore',
      args: { checkpoint: 'baseline' },
      assert: (out) => hasOk(out) && out.includes('baseline'),
    },
    {
      name: 'todo_write',
      args: { todos: [{ id: 't1', content: 'Verify tools', status: 'completed' }] },
      assert: (out) => hasOk(out) && out.includes('"count":1'),
    },
    {
      name: 'plan_mode',
      args: { title: 'Verify', summary: 'Check tools', steps: ['Run checks'] },
      assert: hasOk,
    },
    {
      name: 'save_memory',
      args: { key: '__verify_key', value: 'verified_value', scope: 'session' },
      assert: hasOk,
    },
    {
      name: 'recall_memory',
      args: {},
      assert: (out) => out.includes('__verify_key'),
    },
    {
      name: 'search_memory',
      args: { query: 'verified_value' },
      assert: (out) => out.includes('__verify_key'),
    },
    {
      name: 'context_inspect',
      args: {},
      assert: (out) => out.includes('"estimatedTokens"'),
    },
    {
      name: 'delete_memory',
      args: { key: '__verify_key', scope: 'session' },
      assert: hasOk,
    },
    {
      name: 'eval_math',
      args: { expression: '(12 * 4) + Math.sqrt(16)' },
      assert: (out) => out.includes('52'),
    },
    {
      name: 'regex_test',
      args: { pattern: 'function\\s+(\\w+)', path: 'verify/sample.ts' },
      assert: (out) => out.includes('"greet"'),
    },
    {
      name: 'json_transform',
      args: { jsonText: '{"items":[{"n":1},{"n":4}]}', expression: 'data.items.reduce((s,x)=>s+x.n,0)' },
      assert: (out) => out.includes('5'),
    },
    {
      name: 'csv_query',
      args: { csvText: 'name,role\nAda,Engineer\nAlan,Researcher', filterColumn: 'role', filterValue: 'eng' },
      assert: (out) => out.includes('Ada') && !out.includes('Alan'),
    },
    {
      name: 'google_search',
      args: { query: geminiConfigured ? 'What is TypeScript?' : '' },
      assert: (out) =>
        geminiConfigured ? !out.includes('"error"') && out.includes('"answer"') : out.includes('query is required'),
    },
    {
      name: 'url_context',
      args: {
        urls: ['http://127.0.0.1:3000/api/health'],
        question: 'Inspect URL',
      },
      assert: (out) => out.includes('blocked'),
    },
    {
      name: 'research_context',
      args: {
        topic: geminiConfigured ? 'Vite bundler overview' : '',
        includeWorkspaceFiles: true,
      },
      assert: (out) =>
        geminiConfigured ? !out.includes('"error"') && out.includes('"brief"') : out.includes('topic is required'),
    },
    {
      name: 'http_request',
      args: { url: 'http://127.0.0.1:3000/api/health' },
      assert: (out) => out.includes('blocked'),
    },
    {
      name: 'web_fetch',
      args: { url: 'http://127.0.0.1:3000/api/health' },
      assert: (out) => out.includes('blocked'),
    },
    {
      name: 'terminal_exec',
      args: { command: 'node -e "console.log(6 * 7)"' },
      assert: (out) => out.includes('42') && out.includes('"exitCode": 0'),
    },
    {
      name: 'mcp_list_servers',
      args: {},
      assert: (out) => out.includes('"count": 16') && out.includes('"github"') && out.includes('"vercel"'),
    },
    {
      name: 'mcp_call',
      args: { serverId: 'filesystem', toolName: 'list_tree', argsJson: '{}' },
      assert: (out) => hasOk(out) && out.includes('verify/sample.ts'),
    },
    {
      name: 'account_create_app',
      args: {
        name: '__verify_tmp_app',
        description: 'Temp verification app',
        filesJson: '{"index.html":"<h1>Verify</h1>"}',
      },
      assert: (out) => hasOk(out) && out.includes('__verify_tmp_app'),
    },
    {
      name: 'account_list_apps',
      args: {},
      assert: (out) => hasOk(out) && out.includes('__verify_tmp_app'),
    },
    {
      name: 'cordis_inspect',
      args: {},
      assert: (out) => out.includes('Cortex Cordis Container'),
    },
    {
      name: 'cordis_mount',
      args: {
        name: 'Verify Tool',
        description: 'Temporary check',
        toolName: 'verify_echo',
        toolDescription: 'Echoes input',
        parameterName: 'text',
        parameterDescription: 'Input',
        handlerCode: 'return { echoed: String(input) };',
      },
      assert: hasOk,
    },
    {
      name: 'delete_file',
      args: { path: 'verify/sample.ts' },
      assert: (out) => hasOk(out) && out.includes('deleted'),
    },
  ];

  const results: ToolVerificationResult[] = [];
  for (const tc of testCases) {
    const start = Date.now();
    const tool = tools.get(tc.name);
    if (!tool) {
      results.push({
        name: tc.name,
        category: 'runtime',
        isWrite: false,
        status: 'failed',
        durationMs: Date.now() - start,
        detail: 'Tool not registered',
      });
      continue;
    }
    try {
      const output = await tool.execute(tc.args);
      const passed = tc.assert(output);
      results.push({
        name: tc.name,
        category: tool.category,
        isWrite: tool.isWrite,
        status: passed ? 'passed' : 'failed',
        durationMs: Date.now() - start,
        detail: passed ? 'Executed & verified' : `Unexpected output: ${output.slice(0, 120)}`,
      });
    } catch (err) {
      results.push({
        name: tc.name,
        category: tool.category,
        isWrite: tool.isWrite,
        status: 'failed',
        durationMs: Date.now() - start,
        detail: err instanceof Error ? err.message : 'Execution error',
      });
    }
  }

  // Verify account_update_app and clean up any temporary verification app record
  const listTool = tools.get('account_list_apps');
  const updateTool = tools.get('account_update_app');
  if (listTool && updateTool) {
    const updStart = Date.now();
    try {
      const listRaw = await listTool.execute({});
      const parsed = JSON.parse(listRaw) as { apps?: Array<{ id: string; name: string }> };
      const tmpApp = (parsed.apps ?? []).find((a) => a.name === '__verify_tmp_app');
      if (tmpApp) {
        const updOut = await updateTool.execute({
          appId: tmpApp.id,
          description: 'Updated temp verification app',
        });
        const passed = hasOk(updOut) && updOut.includes('Updated temp verification app');
        results.push({
          name: 'account_update_app',
          category: updateTool.category,
          isWrite: updateTool.isWrite,
          status: passed ? 'passed' : 'failed',
          durationMs: Date.now() - updStart,
          detail: passed ? 'Executed & verified' : updOut.slice(0, 120),
        });
        deleteAccountAppForUser('local_workspace', tmpApp.id);
      }
    } catch (err) {
      results.push({
        name: 'account_update_app',
        category: updateTool.category,
        isWrite: updateTool.isWrite,
        status: 'failed',
        durationMs: Date.now() - updStart,
        detail: err instanceof Error ? err.message : 'Execution error',
      });
    }
  }

  ctx.dispose();

  // Also verify PTC run_code execution on a temp PTC session
  const ptcSession: SessionState = { ...tempSession, presetId: 'ptc', files: {}, checkpoints: [], customPlugins: [] };
  const ptcEnv = composeHarnessContext(ptcSession, {
    onWorkspaceChange: () => {},
    onTodosChange: () => {},
    onPlanChange: () => {},
    onMemoryChange: () => {},
    onCordisChange: () => {},
  });
  const ptcStart = Date.now();
  const runCode = ptcEnv.tools.get('run_code');
  if (runCode) {
    try {
      const out = await runCode.execute({
        code: `await tools.write_file({ path: 'ptc.txt', content: 'ok' }); return await tools.list_files({});`,
      });
      const passed = out.includes('ptc.txt');
      results.push({
        name: 'run_code (PTC)',
        category: 'runtime',
        isWrite: true,
        status: passed ? 'passed' : 'failed',
        durationMs: Date.now() - ptcStart,
        detail: passed ? 'PTC VM sandbox verified' : out.slice(0, 120),
      });
    } catch (err) {
      results.push({
        name: 'run_code (PTC)',
        category: 'runtime',
        isWrite: true,
        status: 'failed',
        durationMs: Date.now() - ptcStart,
        detail: err instanceof Error ? err.message : 'PTC failed',
      });
    }
  }
  ptcEnv.ctx.dispose();

  return results;
}
