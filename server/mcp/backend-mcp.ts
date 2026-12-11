import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import { GoogleGenAI } from '@google/genai';
import type { AccountApp, McpActivity, McpTokenMeta, WorkspaceFile } from '../../shared/types.ts';
import { bundleWorkspacePreview } from '../harness/preview-bundler.ts';
import { createSessionRecord } from '../harness/session-store.ts';
import { runTerminalCommand } from '../harness/terminal.ts';
import {
  listAccountAppsFromFirestoreRest,
  listMcpActivitiesFromFirestoreRest,
  rememberUserFirebaseTokens,
  resolveFirebaseIdTokenForUid,
  saveAccountAppToFirestoreRest,
  saveMcpActivityToFirestoreRest,
  sealFirebaseRefreshToken,
  unsealFirebaseRefreshToken,
} from './firestore-rest.ts';
import { buildWwwAuthenticateHeader, unsealOAuthFbRefreshToken, verifyOAuthAccessToken } from './oauth.ts';
import {
  deployAppToVercelReal,
  getConnectedProviderTokenAsync,
  getConnectedVercelCredentialsAsync,
  pushAppToGithubReal,
} from './provider-oauth.ts';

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
  clientName?: string;
  fbRef?: string;
  fbRefreshToken?: string;
  iat: number;
}

const APPS_STORE_PATH = path.join('/tmp', 'cortex-account-apps.json');
const ACTIVITIES_STORE_PATH = path.join('/tmp', 'cortex-mcp-activities.json');
const REVOKED_TOKENS_PATH = path.join('/tmp', 'cortex-mcp-revoked.json');

interface GlobalMcpState {
  accountApps?: Map<string, Map<string, AccountApp>>;
  mcpActivities?: Map<string, McpActivity[]>;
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

function buildDefaultCalcApp(ownerId: string): AccountApp {
  const now = Date.now();
  return {
    id: 'app_73375bfbaf',
    ownerId,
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

function getActivitiesMap(): Map<string, McpActivity[]> {
  if (!state.mcpActivities) {
    state.mcpActivities = new Map();
    try {
      if (fs.existsSync(ACTIVITIES_STORE_PATH)) {
        const raw = JSON.parse(fs.readFileSync(ACTIVITIES_STORE_PATH, 'utf8')) as Record<
          string,
          McpActivity[]
        >;
        for (const [uid, items] of Object.entries(raw)) {
          if (Array.isArray(items)) {
            state.mcpActivities.set(uid, items);
          }
        }
      }
    } catch {
      // Ignore ephemeral disk errors
    }
  }
  return state.mcpActivities;
}

function persistActivitiesMap(): void {
  try {
    const out: Record<string, McpActivity[]> = {};
    for (const [uid, list] of getActivitiesMap().entries()) {
      out[uid] = list.slice(0, 80);
    }
    fs.writeFileSync(ACTIVITIES_STORE_PATH, JSON.stringify(out, null, 2), 'utf8');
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
  fbRefreshToken?: string,
): { token: string; meta: McpTokenMeta } {
  const tokenId = `tok_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const now = Date.now();
  const cleanFbRef = typeof fbRefreshToken === 'string' ? fbRefreshToken.trim() : '';
  if (cleanFbRef) {
    rememberUserFirebaseTokens(user.uid, { refreshToken: cleanFbRef });
  }
  const sealedFbRef = cleanFbRef
    ? sealFirebaseRefreshToken(cleanFbRef, getSigningSecret())
    : undefined;

  const clientLabel = label.trim().slice(0, 80) || `${clientTarget.toUpperCase()} MCP Token`;
  const payload: VerifiedMcpTokenPayload = {
    uid: user.uid,
    email: user.email,
    tokenId,
    clientTarget,
    clientName: clientLabel,
    ...(sealedFbRef ? { fbRef: sealedFbRef } : {}),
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
      label: clientLabel,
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
    const fbRefreshToken = unsealOAuthFbRefreshToken(oauthPayload.fbRef);
    return {
      uid: oauthPayload.uid,
      email: oauthPayload.email,
      tokenId: oauthPayload.tokenId,
      clientTarget: 'universal',
      clientName: oauthPayload.clientName || 'OAuth MCP Client',
      fbRef: oauthPayload.fbRef,
      fbRefreshToken,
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
    const fbRefreshToken = unsealFirebaseRefreshToken(decoded.fbRef, getSigningSecret());
    return {
      ...decoded,
      fbRefreshToken,
    };
  } catch {
    return null;
  }
}

function ensureUserAppsMap(uid: string): Map<string, AccountApp> {
  const apps = getAppsMap();
  let userMap = apps.get(uid);
  if (!userMap) {
    userMap = new Map();
    apps.set(uid, userMap);
  }
  if (!userMap.has('app_73375bfbaf')) {
    userMap.set('app_73375bfbaf', buildDefaultCalcApp(uid));
  }
  return userMap;
}

export function listAccountAppsForUser(uid: string): AccountApp[] {
  const userMap = ensureUserAppsMap(uid);
  return [...userMap.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function getAccountAppForUser(uid: string, appId: string): AccountApp | undefined {
  const userMap = ensureUserAppsMap(uid);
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
  const userMap = ensureUserAppsMap(uid);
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

export async function listAccountAppsForUserAsync(
  uid: string,
  firebaseIdToken?: string | null,
): Promise<AccountApp[]> {
  const userMap = ensureUserAppsMap(uid);
  const idToken = firebaseIdToken || (await resolveFirebaseIdTokenForUid(uid));
  if (idToken) {
    const fsApps = await listAccountAppsFromFirestoreRest(uid, idToken);
    for (const app of fsApps) {
      const cur = userMap.get(app.id);
      if (!cur || app.updatedAt >= cur.updatedAt) {
        userMap.set(app.id, { ...app, ownerId: uid });
      }
    }
    if (fsApps.length > 0) persistAppsMap();
  }
  return [...userMap.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getAccountAppForUserAsync(
  uid: string,
  appId: string,
  firebaseIdToken?: string | null,
): Promise<AccountApp | undefined> {
  const local = getAccountAppForUser(uid, appId);
  if (local) return local;
  const all = await listAccountAppsForUserAsync(uid, firebaseIdToken);
  return all.find((a) => a.id === appId);
}

export async function saveAccountAppForUserAsync(
  uid: string,
  input: {
    id?: string;
    name: string;
    description: string;
    entryFile?: string;
    source: 'cortex' | 'mcp' | 'manual';
    files: Record<string, string | WorkspaceFile>;
  },
  firebaseIdToken?: string | null,
): Promise<{ app: AccountApp; syncedToCloud: boolean }> {
  const record = saveAccountAppForUser(uid, input);
  const idToken = firebaseIdToken || (await resolveFirebaseIdTokenForUid(uid));
  let syncedToCloud = false;
  if (idToken) {
    syncedToCloud = await saveAccountAppToFirestoreRest(uid, record, idToken);
  }
  return { app: record, syncedToCloud };
}

export function deleteAccountAppForUser(uid: string, appId: string): boolean {
  const userMap = getAppsMap().get(uid);
  if (!userMap) return false;
  const ok = userMap.delete(appId);
  if (ok) persistAppsMap();
  return ok;
}

export function syncAccountAppsFromClient(uid: string, apps: AccountApp[]): AccountApp[] {
  const userMap = ensureUserAppsMap(uid);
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

export async function recordMcpActivityForUser(
  uid: string,
  input: {
    toolName: string;
    clientName: string;
    status: 'success' | 'error';
    summary: string;
    appId?: string;
    appName?: string;
    detail?: string;
  },
  firebaseIdToken?: string | null,
): Promise<McpActivity> {
  const now = Date.now();
  const activity: McpActivity = {
    id: `act_${now.toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    ownerId: uid,
    toolName: input.toolName.slice(0, 80),
    clientName: input.clientName.slice(0, 80) || 'External MCP AI',
    status: input.status === 'error' ? 'error' : 'success',
    summary: input.summary.slice(0, 400),
    ...(input.appId ? { appId: input.appId.slice(0, 128) } : {}),
    ...(input.appName ? { appName: input.appName.slice(0, 120) } : {}),
    ...(input.detail ? { detail: input.detail.slice(0, 2000) } : {}),
    createdAt: now,
    updatedAt: now,
  };

  const map = getActivitiesMap();
  const existing = map.get(uid) ?? [];
  map.set(uid, [activity, ...existing].slice(0, 80));
  persistActivitiesMap();

  const idToken = firebaseIdToken || (await resolveFirebaseIdTokenForUid(uid));
  if (idToken) {
    await saveMcpActivityToFirestoreRest(uid, activity, idToken);
  }
  return activity;
}

export async function listMcpActivitiesForUserAsync(
  uid: string,
  firebaseIdToken?: string | null,
): Promise<McpActivity[]> {
  const map = getActivitiesMap();
  const local = map.get(uid) ?? [];
  const merged = new Map<string, McpActivity>();
  for (const item of local) {
    merged.set(item.id, item);
  }

  const idToken = firebaseIdToken || (await resolveFirebaseIdTokenForUid(uid));
  if (idToken) {
    const fsItems = await listMcpActivitiesFromFirestoreRest(uid, idToken);
    for (const item of fsItems) {
      merged.set(item.id, item);
    }
  }

  const sorted = [...merged.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 80);
  if (sorted.length > 0) {
    map.set(uid, sorted);
    persistActivitiesMap();
  }
  return sorted;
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
    description: 'Bundle an account app (HTML, Vite, or React) with esbuild and return preview diagnostics + HTML size.',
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
  opts?: { fbIdToken?: string | null; clientName?: string; origin?: string },
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  const fbIdToken = opts?.fbIdToken ?? null;
  const clientName = opts?.clientName || 'External MCP AI';

  const track = async (info: {
    status: 'success' | 'error';
    summary: string;
    appId?: string;
    appName?: string;
    detail?: string;
  }) => {
    await recordMcpActivityForUser(
      uid,
      {
        toolName: name,
        clientName,
        ...info,
      },
      fbIdToken,
    );
  };

  switch (name) {
    case 'create_app': {
      const appName = String(args.name ?? '').trim();
      const filesRaw = (args.files ?? {}) as Record<string, string>;
      if (!appName || typeof filesRaw !== 'object' || Object.keys(filesRaw).length === 0) {
        const errText = 'Both name and non-empty files map are required.';
        await track({ status: 'error', summary: `create_app failed: ${errText}` });
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: errText }) }],
        };
      }
      const { app: saved, syncedToCloud } = await saveAccountAppForUserAsync(
        uid,
        {
          name: appName,
          description: String(args.description ?? `Created via ${clientName}`),
          entryFile: args.entryFile ? String(args.entryFile) : undefined,
          source: 'mcp',
          files: filesRaw,
        },
        fbIdToken,
      );
      const fileKeys = Object.keys(saved.files);
      await track({
        status: 'success',
        summary: `Created app "${saved.name}" (${fileKeys.length} files)`,
        appId: saved.id,
        appName: saved.name,
        detail: `Files: ${fileKeys.slice(0, 8).join(', ')}`,
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                syncedToCloud,
                appId: saved.id,
                name: saved.name,
                entryFile: saved.entryFile,
                fileCount: fileKeys.length,
                files: fileKeys,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    case 'list_account_apps': {
      const all = await listAccountAppsForUserAsync(uid, fbIdToken);
      const apps = all.map((a) => ({
        id: a.id,
        name: a.name,
        description: a.description,
        source: a.source,
        entryFile: a.entryFile,
        fileCount: Object.keys(a.files).length,
        updatedAt: a.updatedAt,
      }));
      await track({
        status: 'success',
        summary: `Listed ${apps.length} account apps`,
        detail: apps.slice(0, 5).map((a) => `${a.name} (${a.id})`).join(', '),
      });
      return {
        content: [{ type: 'text', text: JSON.stringify({ count: apps.length, apps }, null, 2) }],
      };
    }

    case 'read_account_app': {
      const appId = String(args.appId ?? '').trim();
      const found = await getAccountAppForUserAsync(uid, appId, fbIdToken);
      if (!found) {
        await track({
          status: 'error',
          summary: `read_account_app failed: ${appId} not found`,
          appId,
        });
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: `App not found: ${appId}` }) }],
        };
      }
      await track({
        status: 'success',
        summary: `Read source of "${found.name}" (${Object.keys(found.files).length} files)`,
        appId: found.id,
        appName: found.name,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(found, null, 2) }],
      };
    }

    case 'patch_account_app_file': {
      const appId = String(args.appId ?? '').trim();
      const found = await getAccountAppForUserAsync(uid, appId, fbIdToken);
      if (!found) {
        await track({
          status: 'error',
          summary: `patch_account_app_file failed: ${appId} not found`,
          appId,
        });
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: `App not found: ${appId}` }) }],
        };
      }
      const filePath = String(args.path ?? '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
      if (!filePath) {
        await track({
          status: 'error',
          summary: `patch_account_app_file failed: invalid path`,
          appId: found.id,
          appName: found.name,
        });
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: 'Valid file path is required.' }) }],
        };
      }
      const { app: updated, syncedToCloud } = await saveAccountAppForUserAsync(
        uid,
        {
          id: found.id,
          name: found.name,
          description: found.description,
          entryFile: found.entryFile,
          source: 'mcp',
          files: {
            ...found.files,
            [filePath]: String(args.content ?? ''),
          },
        },
        fbIdToken,
      );
      await track({
        status: 'success',
        summary: `Updated "${filePath}" in "${updated.name}"`,
        appId: updated.id,
        appName: updated.name,
        detail: `Path: ${filePath} (${String(args.content ?? '').length} chars)`,
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              syncedToCloud,
              appId: updated.id,
              path: filePath,
              updatedAt: updated.updatedAt,
            }),
          },
        ],
      };
    }

    case 'run_sandbox_terminal': {
      const cmd = String(args.command ?? '').trim();
      const appId = args.appId ? String(args.appId).trim() : '';
      const appRecord = appId ? await getAccountAppForUserAsync(uid, appId, fbIdToken) : undefined;
      const tempSession = createSessionRecord({ id: `mcp_term_${uid}` });
      if (appRecord) {
        tempSession.files = JSON.parse(JSON.stringify(appRecord.files)) as Record<string, WorkspaceFile>;
      }
      const res = await runTerminalCommand(tempSession, cmd);
      if (appRecord && res.mutated) {
        await saveAccountAppForUserAsync(
          uid,
          {
            id: appRecord.id,
            name: appRecord.name,
            description: appRecord.description,
            entryFile: appRecord.entryFile,
            source: 'mcp',
            files: tempSession.files,
          },
          fbIdToken,
        );
      }
      await track({
        status: res.exitCode === 0 ? 'success' : 'error',
        summary: `Ran terminal: ${cmd.slice(0, 80)} (exit ${res.exitCode})`,
        ...(appRecord ? { appId: appRecord.id, appName: appRecord.name } : {}),
        detail: (res.stdout || res.stderr || '').slice(0, 600),
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }

    case 'preview_app_bundle': {
      const appId = String(args.appId ?? '').trim();
      const found = await getAccountAppForUserAsync(uid, appId, fbIdToken);
      if (!found) {
        await track({
          status: 'error',
          summary: `preview_app_bundle failed: ${appId} not found`,
          appId,
        });
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: `App not found: ${appId}` }) }],
        };
      }
      const html = await bundleWorkspacePreview(found.files);
      const htmlBytes = Buffer.byteLength(html, 'utf8');
      await track({
        status: 'success',
        summary: `Bundled preview for "${found.name}" (${htmlBytes} bytes)`,
        appId: found.id,
        appName: found.name,
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true, appId: found.id, htmlBytes }),
          },
        ],
      };
    }

    case 'deploy_to_vercel': {
      const appId = String(args.appId ?? '').trim();
      const found = await getAccountAppForUserAsync(uid, appId, fbIdToken);
      if (!found) {
        await track({
          status: 'error',
          summary: `deploy_to_vercel failed: ${appId} not found`,
          appId,
        });
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: `App not found: ${appId}` }) }],
        };
      }

      const vercelCreds = await getConnectedVercelCredentialsAsync({ uid, fbIdToken });
      const vercelToken = vercelCreds?.accessToken || process.env['VERCEL_TOKEN']?.trim() || null;

      if (!vercelToken) {
        const msg =
          'Vercel account is not connected. Open Cortex MCP Hub or /oauth/authorize to connect Vercel before deploying.';
        await track({
          status: 'error',
          summary: `deploy_to_vercel requires Vercel OAuth connection`,
          appId: found.id,
          appName: found.name,
          detail: msg,
        });
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: false,
                error: 'vercel_not_connected',
                authRequired: true,
                provider: 'vercel',
                authorizePage: opts?.origin ? `${opts.origin}/oauth/authorize` : '/oauth/authorize',
                message: msg,
              }),
            },
          ],
        };
      }

      try {
        const deployed = await deployAppToVercelReal(
          vercelToken,
          found,
          args.projectName ? String(args.projectName) : undefined,
          vercelCreds?.teamId,
        );
        await track({
          status: 'success',
          summary: `Deployed "${found.name}" live to Vercel (${deployed.deploymentUrl})`,
          appId: found.id,
          appName: found.name,
          detail: deployed.deploymentUrl,
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: true,
                  appId: found.id,
                  name: found.name,
                  ...deployed,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Vercel deployment failed';
        await track({
          status: 'error',
          summary: `deploy_to_vercel failed for "${found.name}"`,
          appId: found.id,
          appName: found.name,
          detail: msg,
        });
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: msg }) }],
        };
      }
    }

    case 'push_to_github': {
      const appId = String(args.appId ?? '').trim();
      const found = await getAccountAppForUserAsync(uid, appId, fbIdToken);
      if (!found) {
        await track({
          status: 'error',
          summary: `push_to_github failed: ${appId} not found`,
          appId,
        });
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: `App not found: ${appId}` }) }],
        };
      }

      const githubToken =
        (await getConnectedProviderTokenAsync('github', { uid, fbIdToken })) ||
        process.env['GITHUB_TOKEN']?.trim() ||
        null;

      if (!githubToken) {
        const msg =
          'GitHub account is not connected. Open Cortex MCP Hub or /oauth/authorize to connect GitHub via OAuth 2.0 + PKCE before pushing.';
        await track({
          status: 'error',
          summary: `push_to_github requires GitHub OAuth connection`,
          appId: found.id,
          appName: found.name,
          detail: msg,
        });
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: false,
                error: 'github_not_connected',
                authRequired: true,
                provider: 'github',
                authorizePage: opts?.origin ? `${opts.origin}/oauth/authorize` : '/oauth/authorize',
                message: msg,
              }),
            },
          ],
        };
      }

      const visibility = args.visibility === 'private' ? 'private' : 'public';
      try {
        const pushed = await pushAppToGithubReal(
          githubToken,
          found,
          args.repositoryName ? String(args.repositoryName) : undefined,
          visibility,
        );
        await track({
          status: 'success',
          summary: `Pushed "${found.name}" (${pushed.fileCount} files) to ${pushed.repoUrl}`,
          appId: found.id,
          appName: found.name,
          detail: pushed.repoUrl,
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: true,
                  appId: found.id,
                  name: found.name,
                  visibility,
                  ...pushed,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'GitHub repository push failed';
        await track({
          status: 'error',
          summary: `push_to_github failed for "${found.name}"`,
          appId: found.id,
          appName: found.name,
          detail: msg,
        });
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: msg }) }],
        };
      }
    }

    case 'google_search': {
      const query = String(args.query ?? '').trim();
      if (!query) {
        await track({ status: 'error', summary: 'google_search failed: query is required' });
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
          await track({
            status: 'success',
            summary: `Searched Google: "${query.slice(0, 120)}"`,
            detail: (resp.text ?? '').slice(0, 600),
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
      await track({
        status: 'success',
        summary: `Searched web knowledge: "${query.slice(0, 120)}"`,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify({ query, results: json.query?.search ?? [] }, null, 2) }],
      };
    }

    default:
      await track({ status: 'error', summary: `Unknown MCP tool invoked: ${name}` });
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

function resolveFriendlyClientName(payload: VerifiedMcpTokenPayload): string {
  if (payload.clientName && payload.clientName.trim()) {
    return payload.clientName.trim().slice(0, 80);
  }
  switch (payload.clientTarget) {
    case 'gemini':
      return 'Gemini MCP';
    case 'gpt':
      return 'ChatGPT MCP';
    case 'claude':
      return 'Claude MCP';
    default:
      return 'External MCP AI';
  }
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

  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000';
  const origin = `${Array.isArray(proto) ? proto[0] : proto}://${Array.isArray(host) ? host[0] : host}`;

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
      const fbIdToken = await resolveFirebaseIdTokenForUid(
        tokenPayload.uid,
        tokenPayload.fbRefreshToken,
      );
      const outcome = await executeBackendMcpTool(tokenPayload.uid, toolName, toolArgs, {
        fbIdToken,
        clientName: resolveFriendlyClientName(tokenPayload),
        origin,
      });
      res.json({
        jsonrpc: '2.0',
        id: rpcId,
        result: outcome,
      });
      return;
    }

    case 'resources/list': {
      const fbIdToken = await resolveFirebaseIdTokenForUid(
        tokenPayload.uid,
        tokenPayload.fbRefreshToken,
      );
      const apps = await listAccountAppsForUserAsync(tokenPayload.uid, fbIdToken);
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
      const fbIdToken = await resolveFirebaseIdTokenForUid(
        tokenPayload.uid,
        tokenPayload.fbRefreshToken,
      );
      const app = match
        ? await getAccountAppForUserAsync(tokenPayload.uid, match[1], fbIdToken)
        : undefined;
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
