import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import type { Request, Response } from 'express';
import type {
  AccountApp,
  OAuthProviderId,
  ProviderAccountInfo,
  ProviderConnectionsStatus,
  ProviderOAuthStatus,
} from '../../shared/types.ts';

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 1000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 5000;

export const PROVIDER_STATE_COOKIE = 'oauth_state_nonce';
export const PROVIDER_SESSION_COOKIE = 'cortex_provider_session';

interface PendingProviderState {
  provider: OAuthProviderId;
  nonceHash: string;
  codeVerifier: string;
  redirectUri: string;
  uid?: string;
  expiresAt: number;
}

interface StoredProviderToken {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  account: ProviderAccountInfo;
}

interface ProviderSessionRecord {
  github?: StoredProviderToken;
  vercel?: StoredProviderToken;
  expiresAt: number;
}

interface GlobalProviderOAuthStore {
  pendingStates?: Map<string, PendingProviderState>;
  sessions?: Map<string, ProviderSessionRecord>;
  uidTokens?: Map<string, { github?: StoredProviderToken; vercel?: StoredProviderToken }>;
  cookieSecret?: Buffer;
}

const g = globalThis as unknown as { __cortexProviderOAuth?: GlobalProviderOAuthStore };
if (!g.__cortexProviderOAuth) {
  g.__cortexProviderOAuth = {};
}
const store = g.__cortexProviderOAuth;
const pendingStates = (store.pendingStates ??= new Map<string, PendingProviderState>());
const sessions = (store.sessions ??= new Map<string, ProviderSessionRecord>());
const uidTokens = (store.uidTokens ??= new Map());

function getCookieSecret(): Buffer {
  const envSecret = process.env['MCP_SIGNING_SECRET'] || process.env['OAUTH_COOKIE_SECRET'];
  if (envSecret && envSecret !== 'MY_MCP_SIGNING_SECRET') {
    return createHash('sha256').update(`provider_oauth:${envSecret}`).digest();
  }
  if (!store.cookieSecret) {
    store.cookieSecret = randomBytes(32);
  }
  return store.cookieSecret;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sealSessionRecord(record: ProviderSessionRecord): string {
  const key = getCookieSecret();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const json = JSON.stringify(record);
  const encrypted = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64url');
}

function unsealSessionRecord(sealed: string | undefined): ProviderSessionRecord | null {
  if (!sealed) return null;
  try {
    const buf = Buffer.from(sealed, 'base64url');
    if (buf.length <= 28) return null;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ciphertext = buf.subarray(28);
    const key = getCookieSecret();
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plain) as ProviderSessionRecord;
    if (!parsed || typeof parsed.expiresAt !== 'number' || parsed.expiresAt <= Date.now()) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  if (!header || typeof header !== 'string') return {};
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function getAppUrl(req?: Request): string {
  const rawEnv = process.env['APP_URL'];
  if (rawEnv && rawEnv !== 'MY_APP_URL' && /^https?:\/\//i.test(rawEnv)) {
    return rawEnv.replace(/\/+$/, '');
  }
  if (req) {
    const protoHeader = req.headers['x-forwarded-proto'];
    const proto =
      (Array.isArray(protoHeader) ? protoHeader[0] : protoHeader)?.split(',')[0]?.trim() ||
      req.protocol ||
      'http';
    const hostHeader = req.headers['x-forwarded-host'] || req.headers.host;
    const host = (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader)?.split(',')[0]?.trim();
    if (host) {
      return `${proto}://${host}`.replace(/\/+$/, '');
    }
  }
  return 'http://localhost:3000';
}

export function getProviderCallbackPath(provider: OAuthProviderId): string {
  return `/auth/${provider}/callback`;
}

export function getProviderRedirectUri(provider: OAuthProviderId, req?: Request): string {
  return `${getAppUrl(req)}${getProviderCallbackPath(provider)}`;
}

export function isAllowedRequestOrigin(req: Request): boolean {
  const originHeader = req.headers.origin;
  if (!originHeader || typeof originHeader !== 'string') return false;
  try {
    const expected = new URL(getAppUrl(req)).origin;
    if (originHeader === expected) return true;
    const hostHeader = req.headers['x-forwarded-host'] || req.headers.host;
    const host = (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader)?.split(',')[0]?.trim();
    if (host && new URL(originHeader).host === host) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function getProviderConfig(provider: OAuthProviderId): {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
} {
  if (provider === 'github') {
    return {
      clientId: (process.env['GITHUB_CLIENT_ID'] || '').trim(),
      clientSecret: (process.env['GITHUB_CLIENT_SECRET'] || '').trim(),
      authorizeUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      scopes: ['repo', 'read:user'],
    };
  }
  return {
    clientId: (process.env['VERCEL_CLIENT_ID'] || '').trim(),
    clientSecret: (process.env['VERCEL_CLIENT_SECRET'] || '').trim(),
    authorizeUrl: 'https://vercel.com/oauth/authorize',
    tokenUrl: 'https://api.vercel.com/login/oauth/token',
    scopes: ['openid', 'email', 'profile', 'offline_access'],
  };
}

function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier, 'utf8').digest('base64url');
  return { codeVerifier, codeChallenge };
}

function getCookieBaseOptions(req: Request, path = '/') {
  const appOrigin = getAppUrl(req);
  const isHttps = appOrigin.startsWith('https://');
  return {
    httpOnly: true,
    secure: isHttps,
    sameSite: (isHttps ? 'none' : 'lax') as 'none' | 'lax',
    path,
  };
}

function readProviderSession(req: Request, uid?: string): ProviderSessionRecord {
  const cookies = parseCookies(req);
  const rawCookie = cookies[PROVIDER_SESSION_COOKIE];
  let record: ProviderSessionRecord | null = null;

  if (rawCookie) {
    if (rawCookie.startsWith('sid.')) {
      const sid = rawCookie.slice(4);
      const mem = sessions.get(sid);
      if (mem && mem.expiresAt > Date.now()) {
        record = mem;
      }
    } else {
      record = unsealSessionRecord(rawCookie);
    }
  }

  const base: ProviderSessionRecord = record ?? { expiresAt: Date.now() + SESSION_TTL_MS };
  if (uid) {
    const byUid = uidTokens.get(uid);
    if (byUid) {
      if (!base.github && byUid.github) base.github = byUid.github;
      if (!base.vercel && byUid.vercel) base.vercel = byUid.vercel;
    }
  }
  return base;
}

function writeProviderSessionCookie(res: Response, req: Request, record: ProviderSessionRecord): void {
  const now = Date.now();
  for (const [k, v] of sessions.entries()) {
    if (v.expiresAt <= now) sessions.delete(k);
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (!oldest) break;
    sessions.delete(oldest);
  }

  const normalized: ProviderSessionRecord = {
    ...(record.github ? { github: record.github } : {}),
    ...(record.vercel ? { vercel: record.vercel } : {}),
    expiresAt: now + SESSION_TTL_MS,
  };

  // Seal directly into HttpOnly cookie so Vercel serverless containers stay statelessly authenticated
  const sealed = sealSessionRecord(normalized);
  res.cookie(PROVIDER_SESSION_COOKIE, sealed, {
    ...getCookieBaseOptions(req, '/'),
    maxAge: SESSION_TTL_MS,
  });
}

export function getProviderConnectionsStatus(
  req: Request,
  uid?: string,
): ProviderConnectionsStatus {
  const session = readProviderSession(req, uid);
  const buildStatus = (provider: OAuthProviderId): ProviderOAuthStatus => {
    const cfg = getProviderConfig(provider);
    const stored = provider === 'github' ? session.github : session.vercel;
    return {
      provider,
      configured: Boolean(cfg.clientId),
      connected: Boolean(stored?.accessToken),
      callbackUrl: getProviderRedirectUri(provider, req),
      pkceSupported: true,
      scopes: cfg.scopes,
      account: stored?.account ?? null,
    };
  };
  return {
    github: buildStatus('github'),
    vercel: buildStatus('vercel'),
  };
}

export function getConnectedProviderToken(
  provider: OAuthProviderId,
  opts: { req?: Request; uid?: string },
): string | null {
  if (opts.req) {
    const session = readProviderSession(opts.req, opts.uid);
    const token = provider === 'github' ? session.github?.accessToken : session.vercel?.accessToken;
    if (token) return token;
  }
  if (opts.uid) {
    const byUid = uidTokens.get(opts.uid);
    const token = provider === 'github' ? byUid?.github?.accessToken : byUid?.vercel?.accessToken;
    if (token) return token;
  }
  return null;
}

export function createProviderAuthorizationUrl(
  provider: OAuthProviderId,
  req: Request,
  res: Response,
  uid?: string,
): { url: string; callbackUrl: string; pkceMethod: 'S256' } | { error: string; callbackUrl: string; missingEnv: string[] } {
  const cfg = getProviderConfig(provider);
  const callbackUrl = getProviderRedirectUri(provider, req);

  if (!cfg.clientId) {
    const prefix = provider === 'github' ? 'GITHUB' : 'VERCEL';
    return {
      error: `${prefix}_CLIENT_ID is not configured in Settings > Secrets.`,
      callbackUrl,
      missingEnv: [`${prefix}_CLIENT_ID`, `${prefix}_CLIENT_SECRET`],
    };
  }

  const now = Date.now();
  for (const [k, v] of pendingStates.entries()) {
    if (v.expiresAt <= now) pendingStates.delete(k);
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldest = pendingStates.keys().next().value;
    if (!oldest) break;
    pendingStates.delete(oldest);
  }

  const state = randomBytes(32).toString('hex');
  const nonce = randomBytes(32).toString('hex');
  const { codeVerifier, codeChallenge } = createPkcePair();

  pendingStates.set(state, {
    provider,
    nonceHash: sha256Hex(nonce),
    codeVerifier,
    redirectUri: callbackUrl,
    uid,
    expiresAt: now + STATE_TTL_MS,
  });

  res.cookie(PROVIDER_STATE_COOKIE, nonce, {
    ...getCookieBaseOptions(req, getProviderCallbackPath(provider)),
    maxAge: 10 * 60 * 1000,
  });

  const params = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: callbackUrl,
    response_type: 'code',
    scope: cfg.scopes.join(' '),
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });

  return {
    url: `${cfg.authorizeUrl}?${params.toString()}`,
    callbackUrl,
    pkceMethod: 'S256',
  };
}

function renderOAuthCallbackHtml(
  provider: OAuthProviderId,
  success: boolean,
  account?: ProviderAccountInfo | null,
  errorMessage?: string,
): string {
  const payload = success
    ? { type: 'OAUTH_AUTH_SUCCESS', provider, account: account ?? null }
    : { type: 'OAUTH_AUTH_ERROR', provider, error: errorMessage || 'Authentication failed' };
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const providerTitle = provider === 'github' ? 'GitHub' : 'Vercel';
  const statusText = success
    ? `${providerTitle} OAuth 2.0 + PKCE connection verified. This window will close automatically.`
    : `${providerTitle} authorization failed: ${errorMessage || 'Unable to complete sign-in.'}`;

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>${providerTitle} OAuth Callback</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; display: flex; min-height: 100vh; align-items: center; justify-content: center; margin: 0; background: #0b0f17; color: #e2e8f0; padding: 24px; text-align: center; }
      .card { max-width: 400px; border: 1px solid #1e293b; border-radius: 16px; background: #111827; padding: 24px; }
      h1 { margin: 0 0 8px; font-size: 16px; }
      p { margin: 0; font-size: 13px; color: #94a3b8; line-height: 1.5; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${success ? `${providerTitle} Connected` : `${providerTitle} Authorization Issue`}</h1>
      <p>${statusText.replace(/</g, '&lt;')}</p>
    </div>
    <script>
      (function () {
        var msg = ${safeJson};
        if (window.opener) {
          window.opener.postMessage(msg, window.location.origin);
          window.close();
        } else {
          setTimeout(function () { window.location.href = '/'; }, 1200);
        }
      })();
    </script>
  </body>
</html>`;
}

function consumeProviderOAuthState(
  provider: OAuthProviderId,
  incomingState: string | undefined,
  cookieNonce: string | undefined,
): PendingProviderState | null {
  if (!incomingState || !cookieNonce) return null;
  const entry = pendingStates.get(incomingState);
  if (!entry) return null;
  pendingStates.delete(incomingState);
  if (entry.provider !== provider || entry.expiresAt <= Date.now()) return null;

  const expectedBuf = Buffer.from(entry.nonceHash, 'utf8');
  const actualBuf = Buffer.from(sha256Hex(cookieNonce), 'utf8');
  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
    return null;
  }
  return entry;
}

export async function handleProviderOAuthCallback(
  provider: OAuthProviderId,
  req: Request,
  res: Response,
): Promise<void> {
  const error = typeof req.query['error'] === 'string' ? req.query['error'] : undefined;
  const errorDesc =
    typeof req.query['error_description'] === 'string' ? req.query['error_description'] : undefined;
  const code = typeof req.query['code'] === 'string' ? req.query['code'] : undefined;
  const state = typeof req.query['state'] === 'string' ? req.query['state'] : undefined;
  const cookies = parseCookies(req);
  const stateNonce = cookies[PROVIDER_STATE_COOKIE];

  res.clearCookie(
    PROVIDER_STATE_COOKIE,
    getCookieBaseOptions(req, getProviderCallbackPath(provider)),
  );

  if (error || !code) {
    res
      .status(400)
      .type('html')
      .send(renderOAuthCallbackHtml(provider, false, null, errorDesc || error || 'Missing authorization code'));
    return;
  }

  const pending = consumeProviderOAuthState(provider, state, stateNonce);
  if (!pending) {
    res
      .status(400)
      .type('html')
      .send(renderOAuthCallbackHtml(provider, false, null, 'Invalid or expired OAuth CSRF state'));
    return;
  }

  const cfg = getProviderConfig(provider);
  try {
    const tokenParams = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: cfg.clientId,
      code,
      redirect_uri: pending.redirectUri,
      code_verifier: pending.codeVerifier,
    });
    if (cfg.clientSecret) {
      tokenParams.set('client_secret', cfg.clientSecret);
    }

    let tokenResp = await fetch(cfg.tokenUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: tokenParams,
    });

    // If Vercel integration endpoint was registered instead of Sign in with Vercel, retry v2 integration exchange
    if (provider === 'vercel' && !tokenResp.ok && cfg.clientSecret) {
      const fallbackResp = await fetch('https://api.vercel.com/v2/oauth/access_token', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: tokenParams,
      });
      if (fallbackResp.ok) {
        tokenResp = fallbackResp;
      }
    }

    const tokenRaw = await tokenResp.text();
    let tokenData: {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    } = {};
    try {
      tokenData = JSON.parse(tokenRaw) as typeof tokenData;
    } catch {
      throw new Error(`Non-JSON token response (${tokenResp.status})`);
    }

    if (!tokenResp.ok || !tokenData.access_token) {
      throw new Error(tokenData.error_description || tokenData.error || 'Token exchange failed');
    }

    let account: ProviderAccountInfo;
    if (provider === 'github') {
      const userRes = await fetch('https://api.github.com/user', {
        headers: {
          Authorization: `Bearer ${tokenData.access_token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'Cortex-Agent-Harness',
        },
      });
      const gh = (await userRes.json()) as {
        id?: number;
        login?: string;
        name?: string;
        email?: string;
        avatar_url?: string;
        html_url?: string;
      };
      if (!userRes.ok || !gh.login) {
        throw new Error('Failed to verify GitHub user profile');
      }
      account = {
        id: String(gh.id ?? gh.login),
        username: gh.login,
        name: gh.name || gh.login,
        ...(gh.email ? { email: gh.email } : {}),
        ...(gh.avatar_url ? { avatarUrl: gh.avatar_url } : {}),
        ...(gh.html_url ? { profileUrl: gh.html_url } : {}),
        connectedAt: Date.now(),
      };
    } else {
      const userRes = await fetch('https://api.vercel.com/v2/user', {
        headers: {
          Authorization: `Bearer ${tokenData.access_token}`,
          Accept: 'application/json',
        },
      });
      const vJson = (await userRes.json()) as {
        user?: {
          id?: string;
          uid?: string;
          username?: string;
          name?: string;
          email?: string;
          avatar?: string;
        };
      };
      const vUser = vJson.user;
      if (!userRes.ok || (!vUser?.username && !vUser?.email && !vUser?.id)) {
        throw new Error('Failed to verify Vercel user profile');
      }
      account = {
        id: String(vUser.id || vUser.uid || vUser.username || 'vercel'),
        username: vUser.username || vUser.email || 'vercel-user',
        name: vUser.name || vUser.username || 'Vercel Account',
        ...(vUser.email ? { email: vUser.email } : {}),
        ...(vUser.avatar ? { avatarUrl: `https://vercel.com/api/www/avatar/${vUser.avatar}?s=64` } : {}),
        profileUrl: vUser.username ? `https://vercel.com/${vUser.username}` : 'https://vercel.com/dashboard',
        connectedAt: Date.now(),
      };
    }

    const stored: StoredProviderToken = {
      accessToken: tokenData.access_token,
      ...(tokenData.refresh_token ? { refreshToken: tokenData.refresh_token } : {}),
      ...(typeof tokenData.expires_in === 'number'
        ? { expiresAt: Date.now() + tokenData.expires_in * 1000 }
        : {}),
      account,
    };

    const existing = readProviderSession(req, pending.uid);
    const updated: ProviderSessionRecord = {
      ...existing,
      [provider]: stored,
      expiresAt: Date.now() + SESSION_TTL_MS,
    };

    if (pending.uid) {
      const curUidMap = uidTokens.get(pending.uid) ?? {};
      curUidMap[provider] = stored;
      uidTokens.set(pending.uid, curUidMap);
    }

    writeProviderSessionCookie(res, req, updated);
    res.status(200).type('html').send(renderOAuthCallbackHtml(provider, true, account));
  } catch (err) {
    console.error(`${provider} OAuth callback error:`, err);
    res
      .status(500)
      .type('html')
      .send(
        renderOAuthCallbackHtml(
          provider,
          false,
          null,
          err instanceof Error ? err.message : 'OAuth token exchange failed',
        ),
      );
  }
}

export function disconnectProvider(
  provider: OAuthProviderId,
  req: Request,
  res: Response,
  uid?: string,
): void {
  const existing = readProviderSession(req, uid);
  const next: ProviderSessionRecord = {
    expiresAt: existing.expiresAt,
    ...(provider === 'github' && existing.vercel ? { vercel: existing.vercel } : {}),
    ...(provider === 'vercel' && existing.github ? { github: existing.github } : {}),
  };
  if (uid) {
    const cur = uidTokens.get(uid);
    if (cur) {
      delete cur[provider];
    }
  }
  if (!next.github && !next.vercel) {
    res.clearCookie(PROVIDER_SESSION_COOKIE, getCookieBaseOptions(req, '/'));
  } else {
    writeProviderSessionCookie(res, req, next);
  }
}

export async function deployAppToVercelReal(
  vercelAccessToken: string,
  appRecord: AccountApp,
  customProjectName?: string,
): Promise<{
  deploymentUrl: string;
  inspectUrl: string;
  deploymentId: string;
  projectName: string;
}> {
  const projectSlug =
    String(customProjectName || appRecord.name || appRecord.id)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 52) || appRecord.id.toLowerCase();

  const filesPayload = Object.values(appRecord.files).map((f) => ({
    file: f.path.replace(/^\/+/, ''),
    data: f.content,
  }));

  const isViteOrPackage = Boolean(appRecord.files['package.json']);
  const payload: Record<string, unknown> = {
    name: projectSlug,
    files: filesPayload,
    target: 'production',
  };
  if (!isViteOrPackage) {
    payload.projectSettings = {
      framework: null,
    };
  }

  const res = await fetch('https://api.vercel.com/v13/deployments', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${vercelAccessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const data = (await res.json()) as {
    id?: string;
    url?: string;
    inspectorUrl?: string;
    name?: string;
    error?: { message?: string; code?: string };
  };

  if (!res.ok || !data.url) {
    throw new Error(data.error?.message || `Vercel API deployment failed (${res.status})`);
  }

  const deploymentUrl = data.url.startsWith('http') ? data.url : `https://${data.url}`;
  return {
    deploymentUrl,
    inspectUrl: data.inspectorUrl || `https://vercel.com/dashboard`,
    deploymentId: data.id || '',
    projectName: data.name || projectSlug,
  };
}

export async function pushAppToGithubReal(
  githubAccessToken: string,
  appRecord: AccountApp,
  customRepoName?: string,
  visibility: 'public' | 'private' = 'public',
): Promise<{
  repoUrl: string;
  cloneUrl: string;
  commitUrl: string;
  owner: string;
  fileCount: number;
}> {
  const ghHeaders = {
    Authorization: `Bearer ${githubAccessToken}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'Cortex-Agent-Harness',
  };

  const userRes = await fetch('https://api.github.com/user', { headers: ghHeaders });
  const userJson = (await userRes.json()) as { login?: string; message?: string };
  if (!userRes.ok || !userJson.login) {
    throw new Error(userJson.message || 'Unable to verify GitHub user account');
  }
  const owner = userJson.login;

  const repoSlug =
    String(customRepoName || appRecord.name || appRecord.id)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || appRecord.id.toLowerCase();

  interface GithubRepoInfo {
    html_url?: string;
    clone_url?: string;
    default_branch?: string;
  }

  let repoInfo: GithubRepoInfo | null = null;
  const createRes = await fetch('https://api.github.com/user/repos', {
    method: 'POST',
    headers: ghHeaders,
    body: JSON.stringify({
      name: repoSlug,
      description: appRecord.description || `Created with Cortex & MAI`,
      private: visibility === 'private',
      auto_init: true,
    }),
  });

  if (createRes.ok) {
    repoInfo = (await createRes.json()) as GithubRepoInfo;
  } else if (createRes.status === 422) {
    const existingRes = await fetch(`https://api.github.com/repos/${owner}/${repoSlug}`, {
      headers: ghHeaders,
    });
    if (existingRes.ok) {
      repoInfo = (await existingRes.json()) as GithubRepoInfo;
    }
  } else {
    const errJson = (await createRes.json().catch(() => ({}))) as { message?: string };
    throw new Error(errJson.message || `GitHub repository creation failed (${createRes.status})`);
  }

  const resolvedRepo = repoInfo as GithubRepoInfo | null;
  if (!resolvedRepo?.html_url) {
    throw new Error('Failed to create or locate GitHub repository.');
  }

  const branch = resolvedRepo.default_branch || 'main';
  const refRes = await fetch(
    `https://api.github.com/repos/${owner}/${repoSlug}/git/ref/heads/${encodeURIComponent(branch)}`,
    { headers: ghHeaders },
  );
  const refData = (await refRes.json()) as { object?: { sha?: string } };
  const baseCommitSha = refData.object?.sha;
  if (!refRes.ok || !baseCommitSha) {
    throw new Error(`Could not resolve branch heads/${branch} in ${owner}/${repoSlug}`);
  }

  const baseCommitRes = await fetch(
    `https://api.github.com/repos/${owner}/${repoSlug}/git/commits/${baseCommitSha}`,
    { headers: ghHeaders },
  );
  const baseCommitData = (await baseCommitRes.json()) as { tree?: { sha?: string } };
  const baseTreeSha = baseCommitData.tree?.sha;

  const filesList = Object.values(appRecord.files);
  const treeItems: Array<{ path: string; mode: '100644'; type: 'blob'; sha: string }> = [];

  for (const file of filesList) {
    const blobRes = await fetch(`https://api.github.com/repos/${owner}/${repoSlug}/git/blobs`, {
      method: 'POST',
      headers: ghHeaders,
      body: JSON.stringify({
        content: file.content,
        encoding: 'utf-8',
      }),
    });
    const blobJson = (await blobRes.json()) as { sha?: string; message?: string };
    if (!blobRes.ok || !blobJson.sha) {
      throw new Error(blobJson.message || `Failed to create blob for ${file.path}`);
    }
    treeItems.push({
      path: file.path.replace(/^\/+/, ''),
      mode: '100644',
      type: 'blob',
      sha: blobJson.sha,
    });
  }

  const treeRes = await fetch(`https://api.github.com/repos/${owner}/${repoSlug}/git/trees`, {
    method: 'POST',
    headers: ghHeaders,
    body: JSON.stringify({
      ...(baseTreeSha ? { base_tree: baseTreeSha } : {}),
      tree: treeItems,
    }),
  });
  const treeJson = (await treeRes.json()) as { sha?: string; message?: string };
  if (!treeRes.ok || !treeJson.sha) {
    throw new Error(treeJson.message || 'Failed to create Git tree');
  }

  const commitRes = await fetch(`https://api.github.com/repos/${owner}/${repoSlug}/git/commits`, {
    method: 'POST',
    headers: ghHeaders,
    body: JSON.stringify({
      message: `Deploy ${appRecord.name} from Cortex`,
      tree: treeJson.sha,
      parents: [baseCommitSha],
    }),
  });
  const commitJson = (await commitRes.json()) as { sha?: string; html_url?: string; message?: string };
  if (!commitRes.ok || !commitJson.sha) {
    throw new Error(commitJson.message || 'Failed to create Git commit');
  }

  const updateRefRes = await fetch(
    `https://api.github.com/repos/${owner}/${repoSlug}/git/refs/heads/${encodeURIComponent(branch)}`,
    {
      method: 'PATCH',
      headers: ghHeaders,
      body: JSON.stringify({ sha: commitJson.sha }),
    },
  );
  if (!updateRefRes.ok) {
    throw new Error('Failed to push commit to GitHub branch');
  }

  return {
    repoUrl: resolvedRepo.html_url,
    cloneUrl: resolvedRepo.clone_url || `${resolvedRepo.html_url}.git`,
    commitUrl: commitJson.html_url || `${resolvedRepo.html_url}/commit/${commitJson.sha}`,
    owner,
    fileCount: filesList.length,
  };
}
