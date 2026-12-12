import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { Request } from 'express';
import type {
  CustomMcpAuthMethod,
  CustomMcpServerInput,
  McpServerDefinition,
  McpToolSummary,
} from '../../shared/types.ts';
import {
  loadSealedCustomRecordFromFirestoreRest,
  resolveFirebaseIdTokenForUid,
  saveSealedCustomRecordToFirestoreRest,
} from '../mcp/firestore-rest.ts';
import { sealSecretString, unsealSecretString } from '../mcp/core/contracts.ts';
import {
  hydrateUserFromLiveDevice,
  notifyDeviceMutation,
  shouldDeviceServeReads,
  shouldSkipFirestoreForUserWrites,
} from './admin-storage.ts';

interface StoredCustomMcpRecord {
  id: string;
  ownerId: string;
  name: string;
  endpointUrl: string;
  description: string;
  category: string;
  logoId: string;
  logoUrl?: string;
  authMethod: CustomMcpAuthMethod;
  clientId?: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  scopes?: string;
  apiKeyHeader?: string;
  sealedSecret?: string;
  secretHint?: string;
  sealedAccessToken?: string;
  pkceAuthorized?: boolean;
  connected: boolean;
  tools: McpToolSummary[];
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

interface PendingCustomPkceTx {
  txId: string;
  uid: string;
  serverId: string;
  codeVerifier: string;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  createdAt: number;
}

interface GlobalCustomMcpState {
  byOwner?: Map<string, Map<string, StoredCustomMcpRecord>>;
  pkceTx?: Map<string, PendingCustomPkceTx>;
  loadedFromDisk?: boolean;
}

const STORAGE_PATH = '/tmp/cortex-custom-mcps.json';

const g = globalThis as unknown as { __cortexCustomMcpState?: GlobalCustomMcpState };
if (!g.__cortexCustomMcpState) {
  g.__cortexCustomMcpState = {};
}
const state = g.__cortexCustomMcpState;

function getStore(): Map<string, Map<string, StoredCustomMcpRecord>> {
  if (!state.byOwner) {
    state.byOwner = new Map();
  }
  if (!state.loadedFromDisk) {
    state.loadedFromDisk = true;
    try {
      if (fs.existsSync(STORAGE_PATH)) {
        const raw = JSON.parse(
          fs.readFileSync(STORAGE_PATH, 'utf8'),
        ) as Record<string, StoredCustomMcpRecord[]>;
        for (const [owner, list] of Object.entries(raw)) {
          if (!Array.isArray(list)) continue;
          const inner = new Map<string, StoredCustomMcpRecord>();
          for (const rec of list) {
            if (rec?.id) inner.set(rec.id, rec);
          }
          state.byOwner.set(owner, inner);
        }
      }
    } catch {
      // Ignore corrupt ephemeral file
    }
  }
  return state.byOwner;
}

function persistStore(): void {
  try {
    const out: Record<string, StoredCustomMcpRecord[]> = {};
    for (const [owner, inner] of getStore().entries()) {
      out[owner] = [...inner.values()];
    }
    fs.writeFileSync(STORAGE_PATH, JSON.stringify(out), 'utf8');
  } catch {
    // Ignore read-only environments
  }
}

function getPkceTxMap(): Map<string, PendingCustomPkceTx> {
  if (!state.pkceTx) state.pkceTx = new Map();
  const now = Date.now();
  for (const [k, v] of state.pkceTx.entries()) {
    if (now - v.createdAt > 15 * 60 * 1000) state.pkceTx.delete(k);
  }
  return state.pkceTx;
}

function makeHint(secret?: string): string | undefined {
  const s = (secret || '').trim();
  if (!s) return undefined;
  if (s.length <= 6) return '••••';
  return `${s.slice(0, 4)}…${s.slice(-3)}`;
}

export function validateCustomMcpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Please enter a valid https:// MCP server URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('MCP endpoint URL must start with https:// or http://.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host === '169.254.169.254' ||
    host.endsWith('.internal') ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    throw new Error('Private/local network URLs are blocked for custom MCP servers.');
  }
  return parsed;
}

function toPublicMcpDefinition(rec: StoredCustomMcpRecord): McpServerDefinition {
  let hostname = 'custom-mcp';
  try {
    hostname = new URL(rec.endpointUrl).hostname;
  } catch {
    // fallback
  }
  return {
    id: rec.id,
    name: rec.name,
    packageName: hostname,
    category: rec.category || 'Custom MCP',
    description: rec.description || `Custom MCP endpoint at ${hostname}`,
    authMode: rec.authMethod === 'none' ? 'builtin' : 'token',
    requiresSignIn: false,
    connected: rec.connected,
    tools: rec.tools.length > 0 ? rec.tools : [{ name: 'mcp_tools_list', description: 'Discover or call remote MCP tools' }],
    isCustom: true,
    endpointUrl: rec.endpointUrl,
    logoId: rec.logoId || 'custom-bolt',
    ...(rec.logoUrl ? { logoUrl: rec.logoUrl } : {}),
    customAuthMethod: rec.authMethod,
    ...(rec.clientId ? { clientId: rec.clientId } : {}),
    ...(rec.authorizationUrl ? { authorizationUrl: rec.authorizationUrl } : {}),
    ...(rec.tokenUrl ? { tokenUrl: rec.tokenUrl } : {}),
    ...(rec.scopes ? { scopes: rec.scopes } : {}),
    hasSecret: Boolean(rec.sealedSecret || rec.sealedAccessToken),
    ...(rec.secretHint ? { secretHint: rec.secretHint } : {}),
    pkceAuthorized: Boolean(rec.pkceAuthorized || rec.sealedAccessToken),
    ...(rec.lastError ? { lastError: rec.lastError } : {}),
  };
}

async function syncCustomMcpsToCloud(ownerId: string, fbIdToken?: string | null): Promise<void> {
  if (!ownerId) return;
  const inner = getStore().get(ownerId);
  const publicList = inner ? [...inner.values()].map(toPublicMcpDefinition) : [];
  notifyDeviceMutation({
    type: 'save_custom_mcps',
    uid: ownerId,
    customMcps: publicList,
  });

  if (ownerId === 'local_workspace' || shouldSkipFirestoreForUserWrites()) return;
  const idToken = fbIdToken || (await resolveFirebaseIdTokenForUid(ownerId));
  if (!idToken) return;
  const list = inner ? [...inner.values()] : [];
  const sealed = sealSecretString(JSON.stringify(list));
  if (sealed.length <= 3900) {
    await saveSealedCustomRecordToFirestoreRest(ownerId, 'custom_mcps_v1', '__custom_mcps', sealed, idToken);
  }
}

export function hydrateCustomMcpServersFromDevice(
  ownerId: string,
  defs: McpServerDefinition[],
): void {
  if (!ownerId || !Array.isArray(defs) || defs.length === 0) return;
  const store = getStore();
  let inner = store.get(ownerId);
  if (!inner) {
    inner = new Map();
    store.set(ownerId, inner);
  }
  const now = Date.now();
  for (const def of defs) {
    if (!def?.id || !def?.endpointUrl) continue;
    if (!inner.has(def.id)) {
      inner.set(def.id, {
        id: def.id,
        ownerId,
        name: def.name,
        endpointUrl: def.endpointUrl,
        description: def.description,
        category: def.category,
        logoId: def.logoId || 'custom-bolt',
        ...(def.logoUrl ? { logoUrl: def.logoUrl } : {}),
        authMethod: def.customAuthMethod || 'none',
        ...(def.clientId ? { clientId: def.clientId } : {}),
        ...(def.authorizationUrl ? { authorizationUrl: def.authorizationUrl } : {}),
        ...(def.tokenUrl ? { tokenUrl: def.tokenUrl } : {}),
        ...(def.scopes ? { scopes: def.scopes } : {}),
        connected: def.connected,
        tools: def.tools ?? [],
        ...(def.secretHint ? { secretHint: def.secretHint } : {}),
        ...(def.pkceAuthorized ? { pkceAuthorized: def.pkceAuthorized } : {}),
        createdAt: now,
        updatedAt: now,
      });
    }
  }
  persistStore();
}

export async function listCustomMcpServersAsync(
  ownerId: string,
  fbIdToken?: string | null,
): Promise<McpServerDefinition[]> {
  if (shouldDeviceServeReads()) {
    await hydrateUserFromLiveDevice(ownerId);
  }
  const store = getStore();
  let inner = store.get(ownerId);
  if ((!inner || inner.size === 0) && ownerId && ownerId !== 'local_workspace' && !shouldSkipFirestoreForUserWrites()) {
    const idToken = fbIdToken || (await resolveFirebaseIdTokenForUid(ownerId));
    if (idToken) {
      const sealed = await loadSealedCustomRecordFromFirestoreRest(ownerId, 'custom_mcps_v1', idToken);
      if (sealed) {
        const plain = unsealSecretString(sealed);
        if (plain) {
          try {
            const parsed = JSON.parse(plain) as StoredCustomMcpRecord[];
            if (Array.isArray(parsed)) {
              inner = new Map();
              for (const rec of parsed) {
                if (rec?.id) inner.set(rec.id, rec);
              }
              store.set(ownerId, inner);
              persistStore();
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }
  return inner ? [...inner.values()].map(toPublicMcpDefinition) : [];
}

export function listCustomMcpServersSync(ownerId: string): McpServerDefinition[] {
  const inner = getStore().get(ownerId);
  return inner ? [...inner.values()].map(toPublicMcpDefinition) : [];
}

export function getCustomMcpRecord(ownerId: string, serverId: string): StoredCustomMcpRecord | undefined {
  return getStore().get(ownerId)?.get(serverId);
}

function buildAuthHeaders(rec: StoredCustomMcpRecord): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  const accessToken = rec.sealedAccessToken ? unsealSecretString(rec.sealedAccessToken) : undefined;
  const secret = rec.sealedSecret ? unsealSecretString(rec.sealedSecret) : undefined;

  if (rec.authMethod === 'pkce' || rec.authMethod === 'client_credentials') {
    const token = accessToken || secret;
    if (token) headers.Authorization = `Bearer ${token}`;
  } else if (rec.authMethod === 'bearer') {
    if (secret) headers.Authorization = `Bearer ${secret}`;
  } else if (rec.authMethod === 'api_key') {
    if (secret) {
      const headerName = (rec.apiKeyHeader || 'X-API-Key').replace(/[^a-zA-Z0-9_-]/g, '');
      if (headerName) headers[headerName] = secret;
    }
  }
  return headers;
}

async function ensureClientCredentialsToken(rec: StoredCustomMcpRecord): Promise<void> {
  if (rec.authMethod !== 'client_credentials' || rec.sealedAccessToken) return;
  if (!rec.tokenUrl || !rec.clientId || !rec.sealedSecret) return;
  const secret = unsealSecretString(rec.sealedSecret);
  if (!secret) return;
  try {
    validateCustomMcpUrl(rec.tokenUrl);
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: rec.clientId,
      client_secret: secret,
      ...(rec.scopes ? { scope: rec.scopes } : {}),
    });
    const res = await fetch(rec.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
    });
    if (res.ok) {
      const data = (await res.json()) as { access_token?: string };
      if (data.access_token) {
        rec.sealedAccessToken = sealSecretString(data.access_token);
        rec.secretHint = makeHint(data.access_token);
      }
    }
  } catch {
    // Non-fatal fallback
  }
}

function parseJsonRpcResponseText(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? (parsed[0] as Record<string, unknown>) : (parsed as Record<string, unknown>);
    } catch {
      return null;
    }
  }
  // Handle SSE response (`data: {...}`)
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith('data:')) {
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        return JSON.parse(payload) as Record<string, unknown>;
      } catch {
        // continue
      }
    }
  }
  return null;
}

export async function discoverCustomMcpTools(
  ownerId: string,
  serverId: string,
  fbIdToken?: string | null,
): Promise<{ ok: boolean; server: McpServerDefinition; tools: McpToolSummary[]; error?: string }> {
  const rec = getCustomMcpRecord(ownerId, serverId);
  if (!rec) {
    throw new Error(`Custom MCP server not found: ${serverId}`);
  }

  await ensureClientCredentialsToken(rec);
  const headers = buildAuthHeaders(rec);

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);

    // Try standard MCP JSON-RPC initialize first
    const initRes = await fetch(rec.endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'Cortex MCP Hub', version: '2.0.0' },
        },
      }),
      signal: controller.signal,
    });
    const sessionHeader = initRes.headers.get('mcp-session-id');

    const listHeaders = { ...headers, ...(sessionHeader ? { 'mcp-session-id': sessionHeader } : {}) };
    const toolsRes = await fetch(rec.endpointUrl, {
      method: 'POST',
      headers: listHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    const rawText = await toolsRes.text();
    const parsed = parseJsonRpcResponseText(rawText);
    const result = parsed?.result as { tools?: Array<{ name?: string; description?: string }> } | undefined;

    if (toolsRes.ok && Array.isArray(result?.tools)) {
      const mapped: McpToolSummary[] = result.tools
        .filter((t) => typeof t?.name === 'string')
        .slice(0, 40)
        .map((t) => ({
          name: String(t.name),
          description: String(t.description || 'Remote MCP tool').slice(0, 220),
        }));
      rec.tools = mapped;
      rec.lastError = undefined;
      rec.connected = true;
      rec.updatedAt = Date.now();
      persistStore();
      void syncCustomMcpsToCloud(ownerId, fbIdToken);
      return { ok: true, server: toPublicMcpDefinition(rec), tools: mapped };
    }

    const errMsg =
      toolsRes.status === 401
        ? `Remote server returned 401 Unauthorized (${rec.authMethod === 'pkce' ? 'click Authorize PKCE or add token' : 'check credentials'}).`
        : (parsed?.error as { message?: string } | undefined)?.message ||
          `HTTP ${toolsRes.status} from remote MCP endpoint`;
    rec.lastError = errMsg;
    rec.updatedAt = Date.now();
    persistStore();
    return { ok: false, server: toPublicMcpDefinition(rec), tools: rec.tools, error: errMsg };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to reach custom MCP endpoint';
    rec.lastError = msg;
    rec.updatedAt = Date.now();
    persistStore();
    return { ok: false, server: toPublicMcpDefinition(rec), tools: rec.tools, error: msg };
  }
}

export async function saveCustomMcpServerAsync(
  ownerId: string,
  input: CustomMcpServerInput,
  fbIdToken?: string | null,
): Promise<{ server: McpServerDefinition; discoveredOk: boolean; error?: string }> {
  const cleanName = String(input.name ?? '').trim().slice(0, 80);
  if (!cleanName) throw new Error('Server name is required.');
  const parsedUrl = validateCustomMcpUrl(String(input.endpointUrl ?? ''));
  const cleanLogoUrl = input.logoUrl?.trim() ? validateCustomMcpUrl(input.logoUrl.trim()).toString() : undefined;

  const store = getStore();
  let inner = store.get(ownerId);
  if (!inner) {
    inner = new Map();
    store.set(ownerId, inner);
  }

  const slug = cleanName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const id = `custom_${slug || 'mcp'}_${randomUUID().replace(/-/g, '').slice(0, 6)}`;
  const now = Date.now();

  const rawSecret =
    input.authMethod === 'bearer'
      ? input.bearerToken
      : input.authMethod === 'api_key'
        ? input.apiKeyValue
        : input.authMethod === 'client_credentials'
          ? input.clientSecret
          : input.bearerToken || input.clientSecret;

  const rec: StoredCustomMcpRecord = {
    id,
    ownerId,
    name: cleanName,
    endpointUrl: parsedUrl.toString(),
    description: (input.description || '').trim().slice(0, 260) || `Custom MCP server (${parsedUrl.hostname})`,
    category: (input.category || '').trim().slice(0, 48) || 'Custom MCP',
    logoId: (input.logoId || 'custom-bolt').trim().slice(0, 48),
    ...(cleanLogoUrl ? { logoUrl: cleanLogoUrl } : {}),
    authMethod: input.authMethod || 'none',
    ...(input.clientId?.trim() ? { clientId: input.clientId.trim().slice(0, 200) } : {}),
    ...(input.authorizationUrl?.trim()
      ? { authorizationUrl: validateCustomMcpUrl(input.authorizationUrl.trim()).toString() }
      : {}),
    ...(input.tokenUrl?.trim() ? { tokenUrl: validateCustomMcpUrl(input.tokenUrl.trim()).toString() } : {}),
    ...(input.scopes?.trim() ? { scopes: input.scopes.trim().slice(0, 300) } : {}),
    ...(input.apiKeyHeader?.trim() ? { apiKeyHeader: input.apiKeyHeader.trim().slice(0, 80) } : {}),
    ...(rawSecret?.trim() ? { sealedSecret: sealSecretString(rawSecret.trim()), secretHint: makeHint(rawSecret) } : {}),
    ...(input.authMethod === 'pkce' && input.bearerToken?.trim()
      ? { sealedAccessToken: sealSecretString(input.bearerToken.trim()), pkceAuthorized: true }
      : {}),
    connected: true,
    tools: [],
    createdAt: now,
    updatedAt: now,
  };

  inner.set(id, rec);
  persistStore();

  const probe = await discoverCustomMcpTools(ownerId, id, fbIdToken);
  void syncCustomMcpsToCloud(ownerId, fbIdToken);
  return {
    server: probe.server,
    discoveredOk: probe.ok,
    ...(probe.error ? { error: probe.error } : {}),
  };
}

export async function toggleCustomMcpServerAsync(
  ownerId: string,
  serverId: string,
  connected: boolean,
  fbIdToken?: string | null,
): Promise<McpServerDefinition | null> {
  const rec = getCustomMcpRecord(ownerId, serverId);
  if (!rec) return null;
  rec.connected = connected;
  rec.updatedAt = Date.now();
  persistStore();
  void syncCustomMcpsToCloud(ownerId, fbIdToken);
  return toPublicMcpDefinition(rec);
}

export async function deleteCustomMcpServerAsync(
  ownerId: string,
  serverId: string,
  fbIdToken?: string | null,
): Promise<boolean> {
  const inner = getStore().get(ownerId);
  if (!inner) return false;
  const deleted = inner.delete(serverId);
  if (deleted) {
    persistStore();
    void syncCustomMcpsToCloud(ownerId, fbIdToken);
  }
  return deleted;
}

export async function invokeCustomMcpTool(
  ownerId: string,
  serverId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<string> {
  const rec = getCustomMcpRecord(ownerId, serverId);
  if (!rec) {
    return JSON.stringify({ error: `Custom MCP server not found: ${serverId}` });
  }
  if (!rec.connected) {
    return JSON.stringify({ error: `Custom MCP "${rec.name}" is disconnected. Connect it in MCP Hub.` });
  }

  await ensureClientCredentialsToken(rec);
  const headers = buildAuthHeaders(rec);

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    if (toolName === 'mcp_tools_list') {
      const res = await fetch(rec.endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      const raw = await res.text();
      return raw || JSON.stringify({ status: res.status });
    }

    const res = await fetch(rec.endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    const raw = await res.text();
    const parsed = parseJsonRpcResponseText(raw);
    return JSON.stringify(parsed ?? { status: res.status, raw: raw.slice(0, 4000) }, null, 2);
  } catch (err) {
    return JSON.stringify({ error: err instanceof Error ? err.message : 'Custom MCP invocation failed' });
  }
}

export async function startCustomMcpPkceAuthorization(
  ownerId: string,
  serverId: string,
  req: Request,
): Promise<{ authorizeUrl: string }> {
  const rec = getCustomMcpRecord(ownerId, serverId);
  if (!rec) throw new Error('Custom MCP server not found');

  let authUrl = rec.authorizationUrl;
  let tokenUrl = rec.tokenUrl;

  // Attempt RFC 8414 / MCP protected-resource OAuth discovery if URLs were omitted
  if (!authUrl || !tokenUrl) {
    try {
      const origin = new URL(rec.endpointUrl).origin;
      const metaRes = await fetch(`${origin}/.well-known/oauth-authorization-server`);
      if (metaRes.ok) {
        const meta = (await metaRes.json()) as {
          authorization_endpoint?: string;
          token_endpoint?: string;
        };
        authUrl = authUrl || meta.authorization_endpoint;
        tokenUrl = tokenUrl || meta.token_endpoint;
      }
    } catch {
      // ignore discovery fallback failure
    }
  }

  if (!authUrl || !tokenUrl) {
    throw new Error(
      'Authorization URL and Token URL are required for PKCE (or remote server must expose /.well-known/oauth-authorization-server).',
    );
  }
  if (!rec.clientId) {
    throw new Error('Client ID is required to start OAuth 2.1 PKCE authorization.');
  }

  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000';
  const origin = `${Array.isArray(proto) ? proto[0] : proto}://${Array.isArray(host) ? host[0] : host}`;
  const redirectUri = `${origin}/api/mcp/custom/pkce/callback`;

  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const txId = randomBytes(16).toString('base64url');

  getPkceTxMap().set(txId, {
    txId,
    uid: ownerId,
    serverId,
    codeVerifier,
    tokenUrl,
    clientId: rec.clientId,
    clientSecret: rec.sealedSecret ? (unsealSecretString(rec.sealedSecret) ?? undefined) : undefined,
    redirectUri,
    createdAt: Date.now(),
  });

  const target = new URL(authUrl);
  target.searchParams.set('response_type', 'code');
  target.searchParams.set('client_id', rec.clientId);
  target.searchParams.set('redirect_uri', redirectUri);
  target.searchParams.set('code_challenge', codeChallenge);
  target.searchParams.set('code_challenge_method', 'S256');
  target.searchParams.set('state', txId);
  if (rec.scopes) target.searchParams.set('scope', rec.scopes);

  return { authorizeUrl: target.toString() };
}

export async function completeCustomMcpPkceCallback(
  code: string,
  stateParam: string,
): Promise<{ ok: boolean; serverId?: string; message: string }> {
  const tx = getPkceTxMap().get(stateParam);
  if (!tx) {
    return { ok: false, message: 'PKCE session expired or invalid state.' };
  }
  getPkceTxMap().delete(stateParam);

  const rec = getCustomMcpRecord(tx.uid, tx.serverId);
  if (!rec) {
    return { ok: false, message: 'Custom MCP server no longer exists.' };
  }

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: tx.redirectUri,
    client_id: tx.clientId,
    code_verifier: tx.codeVerifier,
    ...(tx.clientSecret ? { client_secret: tx.clientSecret } : {}),
  });

  const res = await fetch(tx.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body,
  });
  const data = (await res.json()) as { access_token?: string; error_description?: string; error?: string };
  if (!res.ok || !data.access_token) {
    rec.lastError = data.error_description || data.error || 'PKCE token exchange failed';
    persistStore();
    return { ok: false, serverId: rec.id, message: rec.lastError };
  }

  rec.sealedAccessToken = sealSecretString(data.access_token);
  rec.secretHint = makeHint(data.access_token);
  rec.pkceAuthorized = true;
  rec.connected = true;
  rec.lastError = undefined;
  rec.updatedAt = Date.now();
  persistStore();

  await discoverCustomMcpTools(tx.uid, rec.id);
  return { ok: true, serverId: rec.id, message: `${rec.name} connected via OAuth 2.1 PKCE.` };
}
