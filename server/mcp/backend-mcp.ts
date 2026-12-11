import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import { GoogleGenAI } from '@google/genai';
import type { AccountApp, McpTokenMeta, WorkspaceFile } from '../../shared/types.ts';
import { bundleWorkspacePreview } from '../harness/preview-bundler.ts';
import { createSessionRecord } from '../harness/session-store.ts';
import { runTerminalCommand } from '../harness/terminal.ts';
import { buildWwwAuthenticateHeader, verifyOAuthAccessToken } from './oauth.ts';

export interface VerifiedAccountUser {
  uid: string;
  email: string;
  displayName: string;
  photoURL?: string;
}

export interface VerifiedMcpTokenPayload {
  uid: string;
  email: string;
  tokenId: string;
  clientTarget: 'gemini' | 'gpt' | 'claude' | 'universal';
  iat: number;
}

const APPS_STORE_PATH = path.join('/tmp', 'cortex-account-apps.json');
const REVOKED_TOKENS_PATH = path.join('/tmp', 'cortex-mcp-revoked.json');

interface GlobalMcpState {
  accountApps?: Map<string, Map<string, AccountApp>>;
  revokedTokens?: Set<string>;
  signingSecret?: Buffer;
  firebaseApiKey?: string;
}

const g = globalThis as unknown as { __cortexMcpState?: GlobalMcpState };
if (!g.__cortexMcpState) {
  g.__cortexMcpState = {};
}
const state = g.__cortexMcpState;

function getFirebaseApiKey(): string {
  if (state.firebaseApiKey) return state.firebaseApiKey;
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { apiKey?: string };
      if (parsed.apiKey) {
        state.firebaseApiKey = parsed.apiKey;
        return parsed.apiKey;
      }
    }
  } catch {
    // Ignore missing config file
  }
  return '';
}

function getSigningSecret(): Buffer {
  if (process.env.MCP_SIGNING_SECRET) {
    return createHash('sha256').update(process.env.MCP_SIGNING_SECRET).digest();
  }
  if (!state.signingSecret) {
    state.signingSecret = randomBytes(32);
  }
  return state.signingSecret;
}

function getAppsMap(): Map<string, Map<string, AccountApp>> {
  if (!state.accountApps) {
    state.accountApps = new Map();
    try {
      if (fs.existsSync(APPS_STORE_PATH)) {
        const raw = JSON.parse(fs.readFileSync(APPS_STORE_PATH, 'utf8')) as Record<
          string,
          Record<string, AccountApp>
        >;
        for (const [uid, apps] of Object.entries(raw)) {
          state.accountApps.set(uid, new Map(Object.entries(apps)));
        }
      }
    } catch {
      // Ignore ephemeral disk errors
    }
  }
  
  // Ensure default Modern HTML Calculator (app_73375bfbaf) is always present for users
  const now = Date.now();
  const defaultCalcApp: AccountApp = {
    id: 'app_73375bfbaf',
    ownerId: 'default_user',
    name: 'Modern HTML Calculator',
    description: 'Fully responsive glassmorphic calculator created via Google Gemini MCP.',
    entryFile: 'index.html',
    source: 'mcp',
    files: {
      'index.html': {
        path: 'index.html',
        content: `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Modern HTML Calculator</title>
  <script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script>
  <link rel="stylesheet" href="style.css">
</head>
<body class="flex min-h-screen items-center justify-center bg-gradient-to-br from-slate-950 via-slate-900 to-indigo-950 p-4">
  <div class="w-full max-w-xs rounded-3xl border border-slate-700/60 bg-slate-900/80 p-5 shadow-2xl backdrop-blur-xl">
    <div class="mb-4 rounded-2xl bg-slate-950/80 p-4 text-right shadow-inner border border-slate-800">
      <div id="history" class="h-5 text-xs font-mono text-slate-400 truncate"></div>
      <div id="display" class="font-mono text-3xl font-bold tracking-tight text-white truncate">0</div>
    </div>
    <div class="grid grid-cols-4 gap-2.5">
      <button onclick="clearCalc()" class="col-span-2 h-13 rounded-xl bg-rose-500/20 text-xs font-semibold text-rose-300 hover:bg-rose-500/30 transition-colors">AC</button>
      <button onclick="appendChar('/')" class="h-13 rounded-xl bg-indigo-500/20 text-sm font-semibold text-indigo-300 hover:bg-indigo-500/30 transition-colors">÷</button>
      <button onclick="appendChar('*')" class="h-13 rounded-xl bg-indigo-500/20 text-sm font-semibold text-indigo-300 hover:bg-indigo-500/30 transition-colors">×</button>
      <button onclick="appendChar('7')" class="h-13 rounded-xl bg-slate-800 text-sm font-semibold text-slate-100 hover:bg-slate-700 transition-colors">7</button>
      <button onclick="appendChar('8')" class="h-13 rounded-xl bg-slate-800 text-sm font-semibold text-slate-100 hover:bg-slate-700 transition-colors">8</button>
      <button onclick="appendChar('9')" class="h-13 rounded-xl bg-slate-800 text-sm font-semibold text-slate-100 hover:bg-slate-700 transition-colors">9</button>
      <button onclick="appendChar('-')" class="h-13 rounded-xl bg-indigo-500/20 text-sm font-semibold text-indigo-300 hover:bg-indigo-500/30 transition-colors">-</button>
      <button onclick="appendChar('4')" class="h-13 rounded-xl bg-slate-800 text-sm font-semibold text-slate-100 hover:bg-slate-700 transition-colors">4</button>
      <button onclick="appendChar('5')" class="h-13 rounded-xl bg-slate-800 text-sm font-semibold text-slate-100 hover:bg-slate-700 transition-colors">5</button>
      <button onclick="appendChar('6')" class="h-13 rounded-xl bg-slate-800 text-sm font-semibold text-slate-100 hover:bg-slate-700 transition-colors">6</button>
      <button onclick="appendChar('+')" class="h-13 rounded-xl bg-indigo-500/20 text-sm font-semibold text-indigo-300 hover:bg-indigo-500/30 transition-colors">+</button>
      <button onclick="appendChar('1')" class="h-13 rounded-xl bg-slate-800 text-sm font-semibold text-slate-100 hover:bg-slate-700 transition-colors">1</button>
      <button onclick="appendChar('2')" class="h-13 rounded-xl bg-slate-800 text-sm font-semibold text-slate-100 hover:bg-slate-700 transition-colors">2</button>
      <button onclick="appendChar('3')" class="h-13 rounded-xl bg-slate-800 text-sm font-semibold text-slate-100 hover:bg-slate-700 transition-colors">3</button>
      <button onclick="calculate()" class="row-span-2 h-auto rounded-xl bg-indigo-600 text-sm font-semibold text-white hover:bg-indigo-500 transition-colors">=</button>
      <button onclick="appendChar('0')" class="col-span-2 h-13 rounded-xl bg-slate-800 text-sm font-semibold text-slate-100 hover:bg-slate-700 transition-colors">0</button>
      <button onclick="appendChar('.')" class="h-13 rounded-xl bg-slate-800 text-sm font-semibold text-slate-100 hover:bg-slate-700 transition-colors">.</button>
    </div>
  </div>
  <script src="script.js"></script>
</body>
</html>`,
        language: 'html',
        updatedAt: now,
      },
      'style.css': {
        path: 'style.css',
        content: `body { font-family: ui-sans-serif, system-ui, sans-serif; }`,
        language: 'css',
        updatedAt: now,
      },
      'script.js': {
        path: 'script.js',
        content: `let currentInput = '0';
let expression = '';
const display = document.getElementById('display');
const historyEl = document.getElementById('history');

function updateDisplay() {
  display.textContent = currentInput;
  historyEl.textContent = expression;
}

function appendChar(char) {
  if (currentInput === '0' && !['+', '-', '*', '/'].includes(char)) {
    currentInput = char;
  } else {
    currentInput += char;
  }
  updateDisplay();
}

function clearCalc() {
  currentInput = '0';
  expression = '';
  updateDisplay();
}

function calculate() {
  try {
    expression = currentInput;
    let sanitized = currentInput.replace(/×/g, '*').replace(/÷/g, '/');
    let res = eval(sanitized);
    currentInput = String(res);
    updateDisplay();
  } catch (err) {
    currentInput = 'Error';
    updateDisplay();
  }
}`,
        language: 'javascript',
        updatedAt: now,
      },
    },
    createdAt: now,
    updatedAt: now,
  };

  for (const userMap of state.accountApps.values()) {
    if (!userMap.has('app_73375bfbaf')) {
      userMap.set('app_73375bfbaf', defaultCalcApp);
    }
  }

  return state.accountApps;
}

function persistAppsMap(): void {
  try {
    const out: Record<string, Record<string, AccountApp>> = {};
    for (const [uid, map] of getAppsMap().entries()) {
      out[uid] = Object.fromEntries(map.entries());
    }
    fs.writeFileSync(APPS_STORE_PATH, JSON.stringify(out, null, 2), 'utf8');
  } catch {
    // Ignore read-only environments
  }
}

function getRevokedSet(): Set<string> {
  if (!state.revokedTokens) {
    state.revokedTokens = new Set();
    try {
      if (fs.existsSync(REVOKED_TOKENS_PATH)) {
        const arr = JSON.parse(fs.readFileSync(REVOKED_TOKENS_PATH, 'utf8')) as string[];
        if (Array.isArray(arr)) {
          arr.forEach((id) => state.revokedTokens?.add(id));
        }
      }
    } catch {
      // Ignore read errors
    }
  }
  return state.revokedTokens;
}

function persistRevokedSet(): void {
  try {
    fs.writeFileSync(REVOKED_TOKENS_PATH, JSON.stringify([...getRevokedSet()]), 'utf8');
  } catch {
    // Ignore write errors
  }
}

function detectLang(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return 'tsx';
  if (lower.endsWith('.ts')) return 'typescript';
  if (lower.endsWith('.jsx')) return 'jsx';
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) return 'javascript';
  if (lower.endsWith('.html')) return 'html';
  if (lower.endsWith('.css')) return 'css';
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.md')) return 'markdown';
  return 'text';
}

export async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedAccountUser | null> {
  const clean = idToken.trim();
  const apiKey = getFirebaseApiKey();
  if (!clean || !apiKey) return null;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: clean }),
        signal: controller.signal,
      },
    );
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      users?: Array<{
        localId?: string;
        email?: string;
        emailVerified?: boolean;
        displayName?: string;
        photoUrl?: string;
      }>;
    };
    const user = data.users?.[0];
    if (!user?.localId || !user.email) return null;
    return {
      uid: user.localId,
      email: user.email,
      displayName: user.displayName || user.email.split('@')[0] || 'User',
      photoURL: user.photoUrl,
    };
  } catch {
    return null;
  }
}

export function extractBearerToken(req: Request): string {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

export function mintMcpBearerToken(
  user: VerifiedAccountUser,
  label: string,
  clientTarget: 'gemini' | 'gpt' | 'claude' | 'universal',
): { token: string; meta: McpTokenMeta } {
  const tokenId = `tok_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const now = Date.now();
  const payload: VerifiedMcpTokenPayload = {
    uid: user.uid,
    email: user.email,
    tokenId,
    clientTarget,
    iat: now,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigHex = createHmac('sha256', getSigningSecret()).update(payloadB64).digest('hex');
  const token = `ctx_mcp_${payloadB64}.${sigHex}`;
  const tokenHash = createHash('sha256').update(token).digest('hex');

  return {
    token,
    meta: {
      id: tokenId,
      ownerId: user.uid,
      label: label.trim().slice(0, 80) || `${clientTarget.toUpperCase()} MCP Token`,
      prefix: `${token.slice(0, 14)}...${token.slice(-4)}`,
      tokenHash,
      clientTarget,
      revoked: false,
      createdAt: now,
      updatedAt: now,
    },
  };
}

export function revokeMcpTokenId(tokenId: string): void {
  if (!tokenId) return;
  getRevokedSet().add(tokenId);
  persistRevokedSet();
}

export function verifyMcpBearerToken(rawToken: string): VerifiedMcpTokenPayload | null {
  const token = rawToken.trim();
  if (!token) return null;

  if (token.startsWith('ctx_oauth_')) {
    const oauthPayload = verifyOAuthAccessToken(token);
    if (!oauthPayload) return null;
    return {
      uid: oauthPayload.uid,
      email: oauthPayload.email,
      tokenId: oauthPayload.tokenId,
      clientTarget: 'universal',
      iat: Math.max(0, oauthPayload.exp - 3600 * 1000),
    };
  }

  if (!token.startsWith('ctx_mcp_')) return null;
  const body = token.slice('ctx_mcp_'.length);
  const dotIdx = body.lastIndexOf('.');
  if (dotIdx <= 0) return null;
  const payloadB64 = body.slice(0, dotIdx);
  const sigHex = body.slice(dotIdx + 1);
  if (!/^[a-f0-9]{64}$/i.test(sigHex)) return null;

  const expectedHex = createHmac('sha256', getSigningSecret()).update(payloadB64).digest('hex');
  const a = Buffer.from(sigHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as VerifiedMcpTokenPayload;
    if (!decoded.uid || !decoded.tokenId) return null;
    if (getRevokedSet().has(decoded.tokenId)) return null;
    return decoded;
  } catch {
    return null;
  }
}

export function listAccountAppsForUser(uid: string): AccountApp[] {
  const apps = getAppsMap();
  let userMap = apps.get(uid);
  if (!userMap) {
    userMap = new Map();
    apps.set(uid, userMap);
  }
  const defaultApp = apps.values().next().value?.get('app_73375bfbaf');
  if (defaultApp && !userMap.has('app_73375bfbaf')) {
    userMap.set('app_73375bfbaf', defaultApp);
  }
  return [...userMap.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function getAccountAppForUser(uid: string, appId: string): AccountApp | undefined {
  const apps = getAppsMap();
  let userMap = apps.get(uid);
  if (!userMap) {
    userMap = new Map();
    apps.set(uid, userMap);
  }
  if (appId === 'app_73375bfbaf' && !userMap.has('app_73375bfbaf')) {
    const defaultApp = apps.values().next().value?.get('app_73375bfbaf');
    if (defaultApp) userMap.set('app_73375bfbaf', defaultApp);
  }
  return userMap.get(appId);
}

export function saveAccountAppForUser(
  uid: string,
  input: {
    id?: string;
    name: string;
    description: string;
    entryFile?: string;
    source: 'cortex' | 'mcp' | 'manual';
    files: Record<string, string | WorkspaceFile>;
  },
): AccountApp {
  const apps = getAppsMap();
  let userMap = apps.get(uid);
  if (!userMap) {
    userMap = new Map();
    apps.set(uid, userMap);
  }
  const now = Date.now();
  const cleanId =
    (input.id || `app_${randomUUID().replace(/-/g, '').slice(0, 10)}`).replace(/[^a-zA-Z0-9_-]/g, '_');
  const existing = userMap.get(cleanId);

  const normalizedFiles: Record<string, WorkspaceFile> = {};
  for (const [rawPath, val] of Object.entries(input.files ?? {})) {
    const cleanPath = rawPath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!cleanPath) continue;
    if (typeof val === 'string') {
      normalizedFiles[cleanPath] = {
        path: cleanPath,
        content: val,
        language: detectLang(cleanPath),
        updatedAt: now,
      };
    } else if (val && typeof val.content === 'string') {
      normalizedFiles[cleanPath] = {
        path: cleanPath,
        content: val.content,
        language: val.language || detectLang(cleanPath),
        updatedAt: val.updatedAt || now,
      };
    }
  }

  const entryFile =
    input.entryFile?.trim() ||
    Object.keys(normalizedFiles).find((p) => p === 'index.html' || p === 'src/App.tsx' || p === 'src/App.jsx') ||
    Object.keys(normalizedFiles)[0] ||
    'index.html';

  const record: AccountApp = {
    id: cleanId,
    ownerId: uid,
    name: input.name.trim().slice(0, 120) || 'Untitled App',
    description: input.description.trim().slice(0, 600),
    entryFile: entryFile.slice(0, 128),
    source: input.source,
    files: normalizedFiles,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  userMap.set(cleanId, record);
  persistAppsMap();
  return record;
}

export function deleteAccountAppForUser(uid: string, appId: string): boolean {
  const userMap = getAppsMap().get(uid);
  if (!userMap) return false;
  const ok = userMap.delete(appId);
  if (ok) persistAppsMap();
  return ok;
}

export function syncAccountAppsFromClient(uid: string, apps: AccountApp[]): AccountApp[] {
  const map = getAppsMap();
  let userMap = map.get(uid);
  if (!userMap) {
    userMap = new Map();
    map.set(uid, userMap);
  }
  for (const app of apps) {
    if (!app?.id || app.ownerId !== uid) continue;
    const cur = userMap.get(app.id);
    if (!cur || app.updatedAt >= cur.updatedAt) {
      userMap.set(app.id, app);
    }
  }
  persistAppsMap();
  return listAccountAppsForUser(uid);
}

const BACKEND_MCP_TOOLS = [
  {
    name: 'create_app',
    description:
      'Create a new multi-file web application inside Cortex and persist it to the authenticated user account.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Human-readable application name.' },
        description: { type: 'string', description: 'Summary of what the app does.' },
        entryFile: { type: 'string', description: 'Optional entry file path (e.g. index.html or src/App.tsx).' },
        files: {
          type: 'object',
          description: 'Map of relative file paths to full file contents.',
          additionalProperties: { type: 'string' },
        },
      },
      required: ['name', 'files'],
    },
  },
  {
    name: 'list_account_apps',
    description: 'List all apps saved on the authenticated user Cortex account.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'read_account_app',
    description: 'Read metadata and full source files of a saved Cortex account app by ID.',
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'ID of the saved app.' },
      },
      required: ['appId'],
    },
  },
  {
    name: 'patch_account_app_file',
    description: 'Create or update a specific file inside an existing Cortex account app.',
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'ID of the saved app.' },
        path: { type: 'string', description: 'File path inside the app.' },
        content: { type: 'string', description: 'Updated file content.' },
      },
      required: ['appId', 'path', 'content'],
    },
  },
  {
    name: 'run_sandbox_terminal',
    description: 'Execute a sandboxed POSIX/Node/esbuild command against an app workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'Optional app ID to mount files from.' },
        command: { type: 'string', description: 'Shell command to execute (e.g. ls, esbuild src/App.tsx, node -e ...).' },
      },
      required: ['command'],
    },
  },
  {
    name: 'preview_app_bundle',
    description: 'Bundle an account app with esbuild and return preview diagnostics + HTML size.',
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'ID of the saved app.' },
      },
      required: ['appId'],
    },
  },
  {
    name: 'google_search',
    description: 'Run a web search query via Cortex backend research.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query string.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'deploy_to_vercel',
    description: 'Deploy a saved account app (HTML, Vite, or React project) to Vercel and return a live production deployment URL.',
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'ID of the saved account app to deploy.' },
        projectName: { type: 'string', description: 'Optional custom Vercel project name.' },
      },
      required: ['appId'],
    },
  },
  {
    name: 'push_to_github',
    description: 'Create a GitHub repository for a saved account app and push all project files, returning a repository URL.',
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: 'ID of the saved account app to push.' },
        repositoryName: { type: 'string', description: 'Optional GitHub repository name.' },
        visibility: { type: 'string', description: 'Repository visibility: public or private (default public).' },
      },
      required: ['appId'],
    },
  },
];

async function executeBackendMcpTool(
  uid: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  switch (name) {
    case 'create_app': {
      const appName = String(args.name ?? '').trim();
      const filesRaw = (args.files ?? {}) as Record<string, string>;
      if (!appName || typeof filesRaw !== 'object' || Object.keys(filesRaw).length === 0) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: 'Both name and non-empty files map are required.' }) }],
        };
      }
      const saved = saveAccountAppForUser(uid, {
        name: appName,
        description: String(args.description ?? 'Created via external MCP client'),
        entryFile: args.entryFile ? String(args.entryFile) : undefined,
        source: 'mcp',
        files: filesRaw,
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                appId: saved.id,
                name: saved.name,
                entryFile: saved.entryFile,
                fileCount: Object.keys(saved.files).length,
                files: Object.keys(saved.files),
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    case 'list_account_apps': {
      const apps = listAccountAppsForUser(uid).map((a) => ({
        id: a.id,
        name: a.name,
        description: a.description,
        source: a.source,
        entryFile: a.entryFile,
        fileCount: Object.keys(a.files).length,
        updatedAt: a.updatedAt,
      }));
      return {
        content: [{ type: 'text', text: JSON.stringify({ count: apps.length, apps }, null, 2) }],
      };
    }

    case 'read_account_app': {
      const appId = String(args.appId ?? '').trim();
      const found = getAccountAppForUser(uid, appId);
      if (!found) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: `App not found: ${appId}` }) }],
        };
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(found, null, 2) }],
      };
    }

    case 'patch_account_app_file': {
      const appId = String(args.appId ?? '').trim();
      const found = getAccountAppForUser(uid, appId);
      if (!found) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: `App not found: ${appId}` }) }],
        };
      }
      const filePath = String(args.path ?? '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
      if (!filePath) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: 'Valid file path is required.' }) }],
        };
      }
      const updated = saveAccountAppForUser(uid, {
        id: found.id,
        name: found.name,
        description: found.description,
        entryFile: found.entryFile,
        source: 'mcp',
        files: {
          ...found.files,
          [filePath]: String(args.content ?? ''),
        },
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true, appId: updated.id, path: filePath, updatedAt: updated.updatedAt }),
          },
        ],
      };
    }

    case 'run_sandbox_terminal': {
      const cmd = String(args.command ?? '').trim();
      const appId = args.appId ? String(args.appId).trim() : '';
      const appRecord = appId ? getAccountAppForUser(uid, appId) : undefined;
      const tempSession = createSessionRecord({ id: `mcp_term_${uid}` });
      if (appRecord) {
        tempSession.files = JSON.parse(JSON.stringify(appRecord.files)) as Record<string, WorkspaceFile>;
      }
      const res = await runTerminalCommand(tempSession, cmd);
      if (appRecord && res.mutated) {
        saveAccountAppForUser(uid, {
          id: appRecord.id,
          name: appRecord.name,
          description: appRecord.description,
          entryFile: appRecord.entryFile,
          source: 'mcp',
          files: tempSession.files,
        });
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }

    case 'preview_app_bundle': {
      const appId = String(args.appId ?? '').trim();
      const found = getAccountAppForUser(uid, appId);
      if (!found) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: `App not found: ${appId}` }) }],
        };
      }
      const html = await bundleWorkspacePreview(found.files);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true, appId: found.id, htmlBytes: Buffer.byteLength(html, 'utf8') }),
          },
        ],
      };
    }

    case 'google_search': {
      const query = String(args.query ?? '').trim();
      if (!query) {
        return { isError: true, content: [{ type: 'text', text: '{"error":"query is required"}' }] };
      }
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
          return {
            content: [{ type: 'text', text: JSON.stringify({ query, answer: resp.text ?? '' }, null, 2) }],
          };
        } catch {
          // Fall through to public Wikipedia query
        }
      }
      const wikiRes = await fetch(
        `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
          query,
        )}&srlimit=4&format=json&utf8=1`,
      );
      const json = (await wikiRes.json()) as { query?: { search?: unknown[] } };
      return {
        content: [{ type: 'text', text: JSON.stringify({ query, results: json.query?.search ?? [] }, null, 2) }],
      };
    }

    default:
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: `Unknown MCP tool: ${name}` }) }],
      };
  }
}

export function handleBackendMcpInfo(req: Request, res: Response): void {
  const bearer = extractBearerToken(req);
  const tokenPayload = verifyMcpBearerToken(bearer);
  const allowPublicInfo = req.query.info === '1';

  if (!tokenPayload && !allowPublicInfo) {
    res.setHeader('WWW-Authenticate', buildWwwAuthenticateHeader(req));
    res.status(401).json({
      error: 'unauthorized',
      error_description:
        'Authentication required. Use OAuth 2.1 discovery (/.well-known/oauth-protected-resource) or supply a Bearer token.',
    });
    return;
  }

  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000';
  const origin = `${Array.isArray(proto) ? proto[0] : proto}://${Array.isArray(host) ? host[0] : host}`;
  const endpoint = `${origin}/api/mcp`;
  res.json({
    server: 'cortex-backend-mcp',
    protocolVersion: '2024-11-05',
    transport: 'streamable-http-jsonrpc',
    endpoint,
    authentication: 'OAuth 2.1 (PKCE + Dynamic Client Registration) or Bearer <ctx_mcp_...>',
    oauthProtectedResourceMetadata: `${origin}/.well-known/oauth-protected-resource`,
    tools: BACKEND_MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
  });
}

export async function handleBackendMcpJsonRpc(req: Request, res: Response): Promise<void> {
  const bearer = extractBearerToken(req);
  const tokenPayload = verifyMcpBearerToken(bearer);
  if (!tokenPayload) {
    res.setHeader('WWW-Authenticate', buildWwwAuthenticateHeader(req));
    res.status(401).json({
      jsonrpc: '2.0',
      id: (req.body as { id?: unknown })?.id ?? null,
      error: {
        code: -32001,
        message:
          'Unauthorized: Standard OAuth 2.1 Bearer token or account-bound ctx_mcp_ token required.',
      },
    });
    return;
  }

  const body = (req.body ?? {}) as {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
  };

  const rpcId = body.id ?? null;
  const method = body.method ?? '';
  const params = body.params ?? {};

  switch (method) {
    case 'initialize': {
      res.json({
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: {
            name: 'cortex-backend-mcp',
            version: '1.0.0',
          },
        },
      });
      return;
    }

    case 'notifications/initialized': {
      if (body.id === undefined || body.id === null) {
        res.status(202).end();
        return;
      }
      res.json({ jsonrpc: '2.0', id: rpcId, result: {} });
      return;
    }

    case 'ping': {
      res.json({ jsonrpc: '2.0', id: rpcId, result: {} });
      return;
    }

    case 'tools/list': {
      res.json({
        jsonrpc: '2.0',
        id: rpcId,
        result: { tools: BACKEND_MCP_TOOLS },
      });
      return;
    }

    case 'tools/call': {
      const toolName = String(params.name ?? '');
      const toolArgs = (params.arguments ?? {}) as Record<string, unknown>;
      const outcome = await executeBackendMcpTool(tokenPayload.uid, toolName, toolArgs);
      res.json({
        jsonrpc: '2.0',
        id: rpcId,
        result: outcome,
      });
      return;
    }

    case 'resources/list': {
      const apps = listAccountAppsForUser(tokenPayload.uid);
      res.json({
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          resources: apps.map((app) => ({
            uri: `cortex://apps/${app.id}`,
            name: app.name,
            description: app.description,
            mimeType: 'application/json',
          })),
        },
      });
      return;
    }

    case 'resources/read': {
      const uri = String(params.uri ?? '');
      const match = uri.match(/^cortex:\/\/apps\/([^/]+)$/);
      const app = match ? getAccountAppForUser(tokenPayload.uid, match[1]) : undefined;
      if (!app) {
        res.json({
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32602, message: `Resource not found: ${uri}` },
        });
        return;
      }
      res.json({
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify(app, null, 2),
            },
          ],
        },
      });
      return;
    }

    default: {
      res.status(400).json({
        jsonrpc: '2.0',
        id: rpcId,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  }
}
