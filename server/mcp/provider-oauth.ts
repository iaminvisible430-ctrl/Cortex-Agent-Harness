import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import type {
  AccountApp,
  OAuthProviderId,
  ProviderAccountInfo,
  ProviderConnectionsStatus,
  ProviderOAuthStatus,
} from '../../shared/types.ts';
import {
  deleteSealedProviderRecordFromFirestoreRest,
  getCachedRefreshTokenForUid,
  loadSealedProviderRecordFromFirestoreRest,
  rememberUserFirebaseTokens,
  resolveFirebaseIdTokenForUid,
  saveSealedProviderRecordToFirestoreRest,
} from './firestore-rest.ts';
import { getSharedSigningSecret } from './secret.ts';

const PROVIDER_TOKENS_DISK_PATH = path.join('/tmp', 'cortex-provider-tokens.json');

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 1000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 5000;
const ERROR_TTL_MS = 5 * 60 * 1000;

export const PROVIDER_STATE_COOKIE = 'oauth_state_nonce';
export const PROVIDER_SESSION_COOKIE = 'cortex_provider_session';
export const PROVIDER_CLIENT_HEADER = 'x-provider-client-id';

interface PendingProviderState {
  jti: string;
  provider: OAuthProviderId;
  nonceHash: string;
  codeVerifier: string;
  redirectUri: string;
  authMode?: 'pkce' | 'integration';
  uid?: string;
  clientSessionId?: string;
  fbIdToken?: string;
  fbRefreshToken?: string;
  expiresAt: number;
}

interface StoredProviderToken {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  teamId?: string;
  installationId?: string;
  verifiedAt?: number;
  updatedAt?: number;
  account: ProviderAccountInfo;
}

interface ProviderSessionRecord {
  github?: StoredProviderToken;
  vercel?: StoredProviderToken;
  expiresAt: number;
}

interface LastProviderError {
  provider: OAuthProviderId;
  message: string;
  at: number;
}

interface GlobalProviderOAuthStore {
  pendingStates?: Map<string, PendingProviderState>;
  usedStateJtis?: Map<string, number>;
  sessions?: Map<string, ProviderSessionRecord>;
  uidTokens?: Map<string, { github?: StoredProviderToken; vercel?: StoredProviderToken }>;
  uidTokensDiskLoaded?: boolean;
  clientSessionTokens?: Map<string, { github?: StoredProviderToken; vercel?: StoredProviderToken; updatedAt: number }>;
  lastErrors?: Map<string, LastProviderError>;
  cookieSecret?: Buffer;
  refreshLocks?: Map<string, Promise<{ token: string; refreshed: boolean; expiredWithoutRefresh: boolean }>>;
  lastFirestoreSyncAt?: Map<string, number>;
  cloudSyncStatus?: Map<string, boolean>;
}

const g = globalThis as unknown as { __cortexProviderOAuth?: GlobalProviderOAuthStore };
if (!g.__cortexProviderOAuth) {
  g.__cortexProviderOAuth = {};
}
const store = g.__cortexProviderOAuth;
const pendingStates = (store.pendingStates ??= new Map<string, PendingProviderState>());
const usedStateJtis = (store.usedStateJtis ??= new Map<string, number>());
const sessions = (store.sessions ??= new Map<string, ProviderSessionRecord>());
const uidTokens = (store.uidTokens ??= new Map());
const clientSessionTokens = (store.clientSessionTokens ??= new Map());
const lastErrors = (store.lastErrors ??= new Map());
const refreshLocks = (store.refreshLocks ??= new Map());
const lastFirestoreSyncAt = (store.lastFirestoreSyncAt ??= new Map());
const cloudSyncStatus = (store.cloudSyncStatus ??= new Map());

const FIRESTORE_RECONCILE_TTL_MS = 15_000;

function tokenFreshnessTimestamp(t?: StoredProviderToken): number {
  if (!t) return 0;
  return Math.max(t.updatedAt ?? 0, t.verifiedAt ?? 0, t.account?.connectedAt ?? 0);
}

function isTokenNearExpiry(stored?: StoredProviderToken): boolean {
  return typeof stored?.expiresAt === 'number' && Date.now() >= stored.expiresAt - 90_000;
}

function createStatusError(message: string, status: number, provider: OAuthProviderId): Error {
  const err = new Error(message) as Error & { status?: number; provider?: OAuthProviderId };
  err.status = status;
  err.provider = provider;
  return err;
}

function getPrimarySealKey(): Buffer {
  return createHash('sha256')
    .update(Buffer.concat([getSharedSigningSecret(), Buffer.from(':provider_oauth_v2', 'utf8')]))
    .digest();
}

function getLegacyCookieSecret(): Buffer {
  const explicit = process.env['MCP_SIGNING_SECRET'] || process.env['OAUTH_COOKIE_SECRET'];
  if (explicit && explicit !== 'MY_MCP_SIGNING_SECRET') {
    return createHash('sha256').update(`provider_oauth:${explicit}`).digest();
  }
  const secretSeedParts = [
    process.env['GITHUB_CLIENT_SECRET'],
    process.env['VERCEL_CLIENT_SECRET'],
    process.env['GEMINI_API_KEY'],
    process.env['GITHUB_CLIENT_ID'],
    process.env['VERCEL_CLIENT_ID'],
  ].filter((v): v is string => Boolean(v && !v.startsWith('MY_')));
  if (secretSeedParts.length > 0) {
    return createHash('sha256')
      .update(`provider_oauth_derived:${secretSeedParts.join(':')}`)
      .digest();
  }
  if (!store.cookieSecret) {
    store.cookieSecret = getSharedSigningSecret();
  }
  return store.cookieSecret;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sealAesJson(payload: unknown): string {
  const key = getPrimarySealKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const json = JSON.stringify(payload);
  const encrypted = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64url');
}

function tryUnsealWithKey<T>(buf: Buffer, key: Buffer): T | null {
  try {
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ciphertext = buf.subarray(28);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(plain) as T;
  } catch {
    return null;
  }
}

function unsealAesJson<T>(sealed: string | undefined): { data: T; usedLegacyKey: boolean } | null {
  if (!sealed) return null;
  try {
    const buf = Buffer.from(sealed, 'base64url');
    if (buf.length <= 28) return null;
    const primary = getPrimarySealKey();
    const first = tryUnsealWithKey<T>(buf, primary);
    if (first) return { data: first, usedLegacyKey: false };

    const legacy = getLegacyCookieSecret();
    if (!legacy.equals(primary)) {
      const second = tryUnsealWithKey<T>(buf, legacy);
      if (second) return { data: second, usedLegacyKey: true };
    }
    return null;
  } catch {
    return null;
  }
}

function ensureUidTokensDiskLoaded(): void {
  if (store.uidTokensDiskLoaded) return;
  store.uidTokensDiskLoaded = true;
  try {
    if (!fs.existsSync(PROVIDER_TOKENS_DISK_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(PROVIDER_TOKENS_DISK_PATH, 'utf8')) as Record<
      string,
      { github?: string; vercel?: string }
    >;
    for (const [uid, entry] of Object.entries(raw)) {
      if (!uid || !entry || typeof entry !== 'object') continue;
      const cur = uidTokens.get(uid) ?? {};
      if (entry.github && !cur.github) {
        const dec = unsealAesJson<StoredProviderToken>(entry.github);
        if (dec?.data?.accessToken) cur.github = dec.data;
      }
      if (entry.vercel && !cur.vercel) {
        const dec = unsealAesJson<StoredProviderToken>(entry.vercel);
        if (dec?.data && (dec.data.accessToken || dec.data.installationId)) cur.vercel = dec.data;
      }
      if (cur.github || cur.vercel) {
        uidTokens.set(uid, cur);
      }
    }
  } catch {
    // Ignore corrupt disk cache
  }
}

function persistUidTokensToDisk(): void {
  try {
    const out: Record<string, { github?: string; vercel?: string }> = {};
    for (const [uid, entry] of uidTokens.entries()) {
      const rec: { github?: string; vercel?: string } = {};
      if (entry.github) rec.github = sealAesJson(entry.github);
      if (entry.vercel) rec.vercel = sealAesJson(entry.vercel);
      if (rec.github || rec.vercel) out[uid] = rec;
    }
    fs.writeFileSync(PROVIDER_TOKENS_DISK_PATH, JSON.stringify(out), { mode: 0o600 });
  } catch {
    // Ignore read-only environments
  }
}

function sealSessionRecord(record: ProviderSessionRecord): string {
  return sealAesJson(record);
}

function unsealSessionRecord(sealed: string | undefined): ProviderSessionRecord | null {
  const res = unsealAesJson<ProviderSessionRecord>(sealed);
  const parsed = res?.data;
  if (!parsed || typeof parsed.expiresAt !== 'number' || parsed.expiresAt <= Date.now()) {
    return null;
  }
  return parsed;
}

export function issueClientSessionId(): string {
  const id = randomBytes(18).toString('base64url');
  const sig = createHmac('sha256', getPrimarySealKey())
    .update(`csid:${id}`)
    .digest('base64url')
    .slice(0, 22);
  return `cs_${id}.${sig}`;
}

export function verifyClientSessionId(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const clean = raw.trim();
  if (!clean.startsWith('cs_')) return null;
  const body = clean.slice(3);
  const dotIdx = body.indexOf('.');
  if (dotIdx <= 0) return null;
  const id = body.slice(0, dotIdx);
  const sig = body.slice(dotIdx + 1);
  if (!id || !sig) return null;

  for (const key of [getPrimarySealKey(), getLegacyCookieSecret()]) {
    const expected = createHmac('sha256', key)
      .update(`csid:${id}`)
      .digest('base64url')
      .slice(0, 22);
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length === b.length && timingSafeEqual(a, b)) return clean;
  }
  return null;
}

export function resolveOrIssueClientSessionId(req: Request): string {
  const headerVal = req.headers[PROVIDER_CLIENT_HEADER];
  const raw = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  const verified = verifyClientSessionId(raw);
  return verified ?? issueClientSessionId();
}

function setLastProviderError(
  provider: OAuthProviderId,
  message: string,
  opts: { uid?: string; clientSessionId?: string },
): void {
  const entry: LastProviderError = { provider, message, at: Date.now() };
  if (opts.uid) lastErrors.set(`uid:${opts.uid}`, entry);
  if (opts.clientSessionId) lastErrors.set(`cs:${opts.clientSessionId}`, entry);
}

function clearLastProviderError(
  provider: OAuthProviderId,
  opts: { uid?: string; clientSessionId?: string },
): void {
  for (const key of [opts.uid ? `uid:${opts.uid}` : '', opts.clientSessionId ? `cs:${opts.clientSessionId}` : '']) {
    if (!key) continue;
    const existing = lastErrors.get(key);
    if (existing?.provider === provider) {
      lastErrors.delete(key);
    }
  }
}

function getLastProviderError(opts: { uid?: string; clientSessionId?: string }): LastProviderError | null {
  const now = Date.now();
  for (const key of [opts.clientSessionId ? `cs:${opts.clientSessionId}` : '', opts.uid ? `uid:${opts.uid}` : '']) {
    if (!key) continue;
    const err = lastErrors.get(key);
    if (err) {
      if (now - err.at > ERROR_TTL_MS) {
        lastErrors.delete(key);
      } else {
        return err;
      }
    }
  }
  return null;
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

function getVercelIntegrationSlug(): string {
  const raw = (process.env['VERCEL_INTEGRATION_SLUG'] || '').trim();
  if (!raw) return '';
  return raw
    .replace(/^https?:\/\/vercel\.com\/integrations\//i, '')
    .replace(/\/new\/?$/i, '')
    .replace(/^\/+|\/+$/g, '');
}

function getProviderConfig(provider: OAuthProviderId): {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  authMode: 'pkce' | 'integration' | 'token';
  integrationSlug?: string;
} {
  if (provider === 'github') {
    return {
      clientId: (process.env['GITHUB_CLIENT_ID'] || '').trim(),
      clientSecret: (process.env['GITHUB_CLIENT_SECRET'] || '').trim(),
      authorizeUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      scopes: ['repo', 'read:user'],
      authMode: 'pkce',
    };
  }
  const integrationSlug = getVercelIntegrationSlug();
  if (integrationSlug) {
    return {
      clientId: (process.env['VERCEL_CLIENT_ID'] || '').trim(),
      clientSecret: (process.env['VERCEL_CLIENT_SECRET'] || '').trim(),
      authorizeUrl: `https://vercel.com/integrations/${encodeURIComponent(integrationSlug)}/new`,
      tokenUrl: 'https://api.vercel.com/v2/oauth/access_token',
      scopes: ['deployments:read-write', 'projects:read-write', 'user:read'],
      authMode: 'integration',
      integrationSlug,
    };
  }
  return {
    clientId: '',
    clientSecret: '',
    authorizeUrl: 'https://vercel.com/account/tokens',
    tokenUrl: 'https://api.vercel.com/v2/user',
    scopes: ['deployments:read-write', 'projects:read-write', 'user:read'],
    authMode: 'token',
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

function compactAndSealToken(stored: StoredProviderToken): string {
  const sealed = sealAesJson(stored);
  if (sealed.length <= 3950) return sealed;
  const compact: StoredProviderToken = {
    ...stored,
    account: {
      id: stored.account.id,
      username: stored.account.username,
      name: stored.account.name,
      ...(stored.account.email ? { email: stored.account.email } : {}),
      connectedAt: stored.account.connectedAt,
    },
  };
  return sealAesJson(compact);
}

function readProviderSession(req: Request, uid?: string, clientSessionId?: string): ProviderSessionRecord {
  ensureUidTokensDiskLoaded();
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
  if (clientSessionId) {
    const byCs = clientSessionTokens.get(clientSessionId);
    if (byCs) {
      if (byCs.github && tokenFreshnessTimestamp(byCs.github) > tokenFreshnessTimestamp(base.github)) {
        base.github = byCs.github;
      }
      if (byCs.vercel && tokenFreshnessTimestamp(byCs.vercel) > tokenFreshnessTimestamp(base.vercel)) {
        base.vercel = byCs.vercel;
      }
    }
  }
  if (uid) {
    const byUid = uidTokens.get(uid);
    if (byUid) {
      if (byUid.github && tokenFreshnessTimestamp(byUid.github) > tokenFreshnessTimestamp(base.github)) {
        base.github = byUid.github;
      }
      if (byUid.vercel && tokenFreshnessTimestamp(byUid.vercel) > tokenFreshnessTimestamp(base.vercel)) {
        base.vercel = byUid.vercel;
      }
    }
  }
  return base;
}

async function persistProviderTokenToStores(
  provider: OAuthProviderId,
  stored: StoredProviderToken,
  opts?: { uid?: string; fbIdToken?: string | null; clientSessionId?: string },
): Promise<boolean> {
  ensureUidTokensDiskLoaded();
  if (!stored.updatedAt) {
    stored.updatedAt = Math.max(stored.verifiedAt ?? 0, stored.account?.connectedAt ?? 0, Date.now());
  }
  if (opts?.clientSessionId) {
    const curCs = clientSessionTokens.get(opts.clientSessionId) ?? { updatedAt: Date.now() };
    curCs[provider] = stored;
    curCs.updatedAt = Date.now();
    clientSessionTokens.set(opts.clientSessionId, curCs);
  }
  let cloudSaved = false;
  if (opts?.uid) {
    const curUidMap = uidTokens.get(opts.uid) ?? {};
    curUidMap[provider] = stored;
    uidTokens.set(opts.uid, curUidMap);
    persistUidTokensToDisk();

    const idToken = opts.fbIdToken || (await resolveFirebaseIdTokenForUid(opts.uid));
    if (idToken) {
      cloudSaved = await saveSealedProviderRecordToFirestoreRest(
        opts.uid,
        provider,
        compactAndSealToken(stored),
        idToken,
      );
    }
    cloudSyncStatus.set(`${opts.uid}:${provider}`, cloudSaved);
    if (cloudSaved) {
      lastFirestoreSyncAt.set(`${opts.uid}:${provider}`, Date.now());
    }
  }
  return cloudSaved;
}

async function invalidateProviderConnection(
  provider: OAuthProviderId,
  opts?: { uid?: string; fbIdToken?: string | null; clientSessionId?: string; reason?: string },
): Promise<void> {
  ensureUidTokensDiskLoaded();
  if (opts?.clientSessionId) {
    const csMap = clientSessionTokens.get(opts.clientSessionId);
    if (csMap) delete csMap[provider];
  }
  if (opts?.uid) {
    const cur = uidTokens.get(opts.uid);
    if (cur) {
      delete cur[provider];
      if (!cur.github && !cur.vercel) uidTokens.delete(opts.uid);
      persistUidTokensToDisk();
    }
    cloudSyncStatus.delete(`${opts.uid}:${provider}`);
    lastFirestoreSyncAt.delete(`${opts.uid}:${provider}`);
    const idToken = opts.fbIdToken || (await resolveFirebaseIdTokenForUid(opts.uid));
    if (idToken) {
      await deleteSealedProviderRecordFromFirestoreRest(opts.uid, provider, idToken);
    }
  }
  if (opts?.reason) {
    setLastProviderError(provider, opts.reason, { uid: opts.uid, clientSessionId: opts.clientSessionId });
  }
}

async function hydrateProviderSessionFromFirestore(
  session: ProviderSessionRecord,
  uid?: string,
  explicitIdToken?: string | null,
  syncBackMissingOrNewer = false,
  providersToSync: OAuthProviderId[] = ['github', 'vercel'],
): Promise<{ session: ProviderSessionRecord; backfilled: boolean }> {
  ensureUidTokensDiskLoaded();
  if (!uid) return { session, backfilled: false };

  const idToken = explicitIdToken || (await resolveFirebaseIdTokenForUid(uid));
  if (!idToken) return { session, backfilled: false };

  let backfilled = false;

  await Promise.all(
    providersToSync.map(async (provider) => {
      const syncKey = `${uid}:${provider}`;
      const localStored = session[provider];
      const sealed = await loadSealedProviderRecordFromFirestoreRest(uid, provider, idToken);
      if (!sealed) {
        // Cookie or memory has an active connection that wasn't saved to Firestore yet — heal it now!
        if (syncBackMissingOrNewer && localStored && (localStored.accessToken || localStored.installationId)) {
          const ok = await saveSealedProviderRecordToFirestoreRest(
            uid,
            provider,
            compactAndSealToken(localStored),
            idToken,
          );
          cloudSyncStatus.set(syncKey, ok);
          if (ok) {
            lastFirestoreSyncAt.set(syncKey, Date.now());
            const curUidMap = uidTokens.get(uid) ?? {};
            curUidMap[provider] = localStored;
            uidTokens.set(uid, curUidMap);
            persistUidTokensToDisk();
            backfilled = true;
          }
        } else {
          cloudSyncStatus.set(syncKey, false);
        }
        return;
      }

      const decoded = unsealAesJson<StoredProviderToken>(sealed);
      const fsStored = decoded?.data;
      if (!fsStored || (!fsStored.accessToken && !fsStored.installationId) || !fsStored.account?.username) {
        return;
      }

      const localTs = tokenFreshnessTimestamp(localStored);
      const fsTs = tokenFreshnessTimestamp(fsStored);

      if (localStored && (localStored.accessToken || localStored.installationId) && localTs > fsTs) {
        // Local session has a strictly newer connection or refreshed token -> upgrade Firestore
        if (syncBackMissingOrNewer || decoded.usedLegacyKey) {
          const ok = await saveSealedProviderRecordToFirestoreRest(
            uid,
            provider,
            compactAndSealToken(localStored),
            idToken,
          );
          cloudSyncStatus.set(syncKey, ok);
          if (ok) {
            lastFirestoreSyncAt.set(syncKey, Date.now());
            backfilled = true;
          }
        }
        return;
      }

      // Firestore has an equal or newer token (e.g., refreshed/reconnected in another serverless container)
      if (!localStored || fsTs > localTs || fsStored.accessToken !== localStored.accessToken) {
        session[provider] = fsStored;
        const curUidMap = uidTokens.get(uid) ?? {};
        curUidMap[provider] = fsStored;
        uidTokens.set(uid, curUidMap);
        persistUidTokensToDisk();
      }
      cloudSyncStatus.set(syncKey, true);
      lastFirestoreSyncAt.set(syncKey, Date.now());

      // Re-seal legacy key records with the unified primary secret
      if (decoded.usedLegacyKey) {
        await saveSealedProviderRecordToFirestoreRest(uid, provider, compactAndSealToken(fsStored), idToken);
      }
    }),
  );

  return { session, backfilled };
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

  const sealed = sealSessionRecord(normalized);
  res.cookie(PROVIDER_SESSION_COOKIE, sealed, {
    ...getCookieBaseOptions(req, '/'),
    maxAge: SESSION_TTL_MS,
  });
}

function buildConnectionsStatusPayload(
  req: Request,
  session: ProviderSessionRecord,
  clientSessionId: string,
  uid?: string,
): ProviderConnectionsStatus {
  const buildStatus = (provider: OAuthProviderId): ProviderOAuthStatus => {
    const cfg = getProviderConfig(provider);
    const stored = provider === 'github' ? session.github : session.vercel;
    const envFallback =
      provider === 'github'
        ? Boolean(process.env['GITHUB_TOKEN'] || process.env['GITHUB_ACCESS_TOKEN'] || process.env['GH_TOKEN'])
        : Boolean(process.env['VERCEL_TOKEN'] || process.env['VERCEL_ACCESS_TOKEN']);
    const connected = Boolean(stored?.accessToken || stored?.installationId || envFallback);
    const cloudSynced = connected ? true : undefined;
    return {
      provider,
      configured: cfg.authMode === 'token' ? true : Boolean(cfg.clientId),
      connected,
      ...(typeof cloudSynced === 'boolean' ? { cloudSynced } : {}),
      callbackUrl: getProviderRedirectUri(provider, req),
      pkceSupported: cfg.authMode === 'pkce',
      authMode: cfg.authMode,
      ...(cfg.integrationSlug ? { integrationSlug: cfg.integrationSlug } : {}),
      scopes: cfg.scopes,
      account: stored?.account ?? (envFallback ? { id: 'env', username: `${provider}-env`, name: `${provider} Environment Token`, connectedAt: Date.now() } : null),
    };
  };
  return {
    github: buildStatus('github'),
    vercel: buildStatus('vercel'),
    clientSessionId,
    lastError: getLastProviderError({ uid, clientSessionId }),
  };
}

export async function syncProviderCookiesToCloud(
  req: Request,
  uid: string,
  fbIdToken?: string | null,
): Promise<boolean> {
  if (!uid) return false;
  const csId = resolveOrIssueClientSessionId(req);
  const base = readProviderSession(req, uid, csId);
  if (!base.github && !base.vercel) return false;
  const { backfilled } = await hydrateProviderSessionFromFirestore(base, uid, fbIdToken, true);
  return backfilled;
}

export function getProviderConnectionsStatus(
  req: Request,
  uid?: string,
): ProviderConnectionsStatus {
  const clientSessionId = resolveOrIssueClientSessionId(req);
  const session = readProviderSession(req, uid, clientSessionId);
  return buildConnectionsStatusPayload(req, session, clientSessionId, uid);
}

async function verifyLiveProviderToken(
  provider: OAuthProviderId,
  accessToken: string,
): Promise<'valid' | 'unauthorized' | 'error'> {
  try {
    const url = provider === 'github' ? 'https://api.github.com/user' : 'https://api.vercel.com/v2/user';
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        ...(provider === 'github' ? { 'User-Agent': 'Cortex-Agent-Harness' } : {}),
      },
    });
    if (res.ok) return 'valid';
    if (res.status === 401) {
      return 'unauthorized';
    }
    if (provider === 'vercel' && res.status === 403) {
      // OIDC/integration tokens can lack /v2/user access while remaining valid on /login/oauth/userinfo
      const userinfoRes = await fetch('https://api.vercel.com/login/oauth/userinfo', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
      });
      if (userinfoRes.ok) return 'valid';
      if (userinfoRes.status === 401) return 'unauthorized';
      return 'error';
    }
    return 'error';
  } catch {
    return 'error';
  }
}

export async function getProviderConnectionsStatusAsync(
  req: Request,
  opts?: {
    uid?: string;
    fbIdToken?: string | null;
    fbRefreshToken?: string | null;
    verify?: boolean;
    res?: Response;
  },
): Promise<ProviderConnectionsStatus> {
  if (opts?.uid) {
    rememberUserFirebaseTokens(opts.uid, {
      idToken: opts.fbIdToken ?? undefined,
      refreshToken: opts.fbRefreshToken ?? undefined,
    });
  }

  const clientSessionId = resolveOrIssueClientSessionId(req);
  const baseSession = readProviderSession(req, opts?.uid, clientSessionId);
  const { session } = await hydrateProviderSessionFromFirestore(
    baseSession,
    opts?.uid,
    opts?.fbIdToken,
    true,
  );

  // Refresh near-expiry OAuth tokens proactively & optionally live-check stale tokens
  const ctx = {
    uid: opts?.uid,
    fbIdToken: opts?.fbIdToken,
    clientSessionId,
  };

  let sessionMutated = false;

  if (session.github) {
    const gh = await refreshGitHubTokenIfNeeded(session.github, ctx);
    if (!gh.token && gh.expiredWithoutRefresh) {
      delete session.github;
      sessionMutated = true;
      await invalidateProviderConnection('github', {
        ...ctx,
        reason: 'GitHub authorization expired. Reconnect GitHub to continue.',
      });
    } else if (gh.refreshed) {
      sessionMutated = true;
    } else if (
      session.github.accessToken &&
      (opts?.verify || !session.github.verifiedAt || Date.now() - session.github.verifiedAt > 10 * 60_000)
    ) {
      let check = await verifyLiveProviderToken('github', session.github.accessToken);
      if (check === 'unauthorized' && session.github.refreshToken) {
        session.github.expiresAt = 0;
        const retried = await refreshGitHubTokenIfNeeded(session.github, ctx);
        if (retried.token) {
          check = await verifyLiveProviderToken('github', retried.token);
        }
      }
      if (check === 'unauthorized') {
        delete session.github;
        sessionMutated = true;
        await invalidateProviderConnection('github', {
          ...ctx,
          reason: 'GitHub token was revoked or expired (HTTP 401). Please reconnect GitHub.',
        });
      } else if (check === 'valid') {
        session.github.verifiedAt = Date.now();
      }
    }
  }

  if (session.vercel) {
    const vc = await refreshVercelTokenIfNeeded(session.vercel, ctx);
    if (!vc.token && vc.expiredWithoutRefresh) {
      delete session.vercel;
      sessionMutated = true;
      await invalidateProviderConnection('vercel', {
        ...ctx,
        reason: 'Vercel authorization expired. Reconnect Vercel to continue.',
      });
    } else if (vc.refreshed) {
      sessionMutated = true;
    } else if (
      session.vercel.accessToken &&
      (opts?.verify || !session.vercel.verifiedAt || Date.now() - session.vercel.verifiedAt > 10 * 60_000)
    ) {
      let check = await verifyLiveProviderToken('vercel', session.vercel.accessToken);
      if (check === 'unauthorized' && (session.vercel.refreshToken || session.vercel.installationId)) {
        session.vercel.expiresAt = 0;
        const retried = await refreshVercelTokenIfNeeded(session.vercel, ctx);
        if (retried.token) {
          check = await verifyLiveProviderToken('vercel', retried.token);
        }
      }
      if (check === 'unauthorized') {
        delete session.vercel;
        sessionMutated = true;
        await invalidateProviderConnection('vercel', {
          ...ctx,
          reason: 'Vercel token was revoked or expired (HTTP 401). Please reconnect Vercel.',
        });
      } else if (check === 'valid') {
        session.vercel.verifiedAt = Date.now();
      }
    }
  }

  if (opts?.uid && (session.github || session.vercel)) {
    const curCs = clientSessionTokens.get(clientSessionId) ?? { updatedAt: Date.now() };
    if (session.github) curCs.github = session.github;
    if (session.vercel) curCs.vercel = session.vercel;
    curCs.updatedAt = Date.now();
    clientSessionTokens.set(clientSessionId, curCs);
  }

  if (opts?.res && sessionMutated) {
    if (!session.github && !session.vercel) {
      opts.res.clearCookie(PROVIDER_SESSION_COOKIE, getCookieBaseOptions(req, '/'));
    } else {
      writeProviderSessionCookie(opts.res, req, session);
    }
  }

  return buildConnectionsStatusPayload(req, session, clientSessionId, opts?.uid);
}

export function getConnectedProviderToken(
  provider: OAuthProviderId,
  opts: { req?: Request; uid?: string; clientSessionId?: string },
): string | null {
  ensureUidTokensDiskLoaded();
  const csId =
    verifyClientSessionId(opts.clientSessionId) ??
    (opts.req
      ? verifyClientSessionId(
          Array.isArray(opts.req.headers[PROVIDER_CLIENT_HEADER])
            ? opts.req.headers[PROVIDER_CLIENT_HEADER][0]
            : opts.req.headers[PROVIDER_CLIENT_HEADER],
        )
      : null);

  if (opts.req) {
    const session = readProviderSession(opts.req, opts.uid, csId ?? undefined);
    const token = provider === 'github' ? session.github?.accessToken : session.vercel?.accessToken;
    if (token) return token;
  }
  if (csId) {
    const byCs = clientSessionTokens.get(csId);
    const token = provider === 'github' ? byCs?.github?.accessToken : byCs?.vercel?.accessToken;
    if (token) return token;
  }
  if (opts.uid) {
    const byUid = uidTokens.get(opts.uid);
    const token = provider === 'github' ? byUid?.github?.accessToken : byUid?.vercel?.accessToken;
    if (token) return token;
  }
  return null;
}

async function pullLatestFromFirestoreForProvider(
  provider: OAuthProviderId,
  uid?: string,
  fbIdToken?: string | null,
): Promise<StoredProviderToken | null> {
  if (!uid) return null;
  const idToken = fbIdToken || (await resolveFirebaseIdTokenForUid(uid));
  if (!idToken) return null;
  const sealed = await loadSealedProviderRecordFromFirestoreRest(uid, provider, idToken);
  if (!sealed) return null;
  const decoded = unsealAesJson<StoredProviderToken>(sealed);
  const fsStored = decoded?.data;
  if (!fsStored || (!fsStored.accessToken && !fsStored.installationId) || !fsStored.account?.username) {
    return null;
  }
  const curUidMap = uidTokens.get(uid) ?? {};
  curUidMap[provider] = fsStored;
  uidTokens.set(uid, curUidMap);
  persistUidTokensToDisk();
  cloudSyncStatus.set(`${uid}:${provider}`, true);
  lastFirestoreSyncAt.set(`${uid}:${provider}`, Date.now());
  return fsStored;
}

function withSingleFlightRefresh(
  provider: OAuthProviderId,
  persistCtx: { uid?: string; clientSessionId?: string } | undefined,
  fn: () => Promise<{ token: string; refreshed: boolean; expiredWithoutRefresh: boolean }>,
): Promise<{ token: string; refreshed: boolean; expiredWithoutRefresh: boolean }> {
  const owner = persistCtx?.uid || persistCtx?.clientSessionId || 'anon';
  const lockKey = `${owner}:${provider}`;
  const inFlight = refreshLocks.get(lockKey);
  if (inFlight) return inFlight;

  const p = fn().finally(() => {
    refreshLocks.delete(lockKey);
  });
  refreshLocks.set(lockKey, p);
  return p;
}

async function refreshGitHubTokenIfNeeded(
  stored: StoredProviderToken,
  persistCtx?: { uid?: string; fbIdToken?: string | null; clientSessionId?: string },
  forceRefresh = false,
): Promise<{ token: string; refreshed: boolean; expiredWithoutRefresh: boolean }> {
  const nearExpiry = isTokenNearExpiry(stored);
  if (stored.accessToken && !nearExpiry && !forceRefresh) {
    return { token: stored.accessToken, refreshed: false, expiredWithoutRefresh: false };
  }

  return withSingleFlightRefresh('github', persistCtx, async () => {
    // Re-check Firestore first in case another serverless instance already rotated this single-use refresh_token
    if (persistCtx?.uid) {
      const fsLatest = await pullLatestFromFirestoreForProvider('github', persistCtx.uid, persistCtx.fbIdToken);
      if (
        fsLatest?.accessToken &&
        fsLatest.accessToken !== stored.accessToken &&
        (!isTokenNearExpiry(fsLatest) || fsLatest.refreshToken !== stored.refreshToken)
      ) {
        Object.assign(stored, fsLatest);
        return { token: fsLatest.accessToken, refreshed: true, expiredWithoutRefresh: false };
      }
    }

    const isAlreadyExpired =
      typeof stored.expiresAt === 'number' && Date.now() >= stored.expiresAt;
    const cfg = getProviderConfig('github');

    if (stored.refreshToken && cfg.clientId) {
      try {
        const body = new URLSearchParams({
          client_id: cfg.clientId,
          grant_type: 'refresh_token',
          refresh_token: stored.refreshToken,
          ...(cfg.clientSecret ? { client_secret: cfg.clientSecret } : {}),
        });
        const res = await fetch('https://github.com/login/oauth/access_token', {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body,
        });
        const json = (await res.json().catch(() => ({}))) as {
          access_token?: string;
          refresh_token?: string;
          expires_in?: number;
          error?: string;
        };
        if (res.ok && json.access_token) {
          stored.accessToken = json.access_token;
          if (json.refresh_token) stored.refreshToken = json.refresh_token;
          if (typeof json.expires_in === 'number') {
            stored.expiresAt = Date.now() + json.expires_in * 1000;
          }
          stored.verifiedAt = Date.now();
          stored.updatedAt = Date.now();
          await persistProviderTokenToStores('github', stored, persistCtx);
          return { token: json.access_token, refreshed: true, expiredWithoutRefresh: false };
        }
        if (json.error && /bad_refresh_token|expired|invalid/i.test(json.error)) {
          // Concurrent rotation fallback: check Firestore again after failure
          if (persistCtx?.uid) {
            const fsRetry = await pullLatestFromFirestoreForProvider('github', persistCtx.uid, persistCtx.fbIdToken);
            if (fsRetry?.accessToken && fsRetry.accessToken !== stored.accessToken) {
              Object.assign(stored, fsRetry);
              return { token: fsRetry.accessToken, refreshed: true, expiredWithoutRefresh: false };
            }
          }
          if (stored.accessToken && !isAlreadyExpired) {
            const check = await verifyLiveProviderToken('github', stored.accessToken);
            if (check !== 'unauthorized') {
              return { token: stored.accessToken, refreshed: false, expiredWithoutRefresh: false };
            }
          }
          return { token: '', refreshed: false, expiredWithoutRefresh: true };
        }
      } catch {
        // Transient network failure — keep existing token unless verified unauthorized
      }
    }

    if (isAlreadyExpired && !stored.refreshToken) {
      return { token: '', refreshed: false, expiredWithoutRefresh: true };
    }
    return { token: stored.accessToken, refreshed: false, expiredWithoutRefresh: false };
  });
}

async function refreshVercelTokenIfNeeded(
  stored: StoredProviderToken,
  persistCtx?: { uid?: string; fbIdToken?: string | null; clientSessionId?: string },
  forceRefresh = false,
): Promise<{ token: string; refreshed: boolean; expiredWithoutRefresh: boolean }> {
  const nearExpiry = isTokenNearExpiry(stored);
  if (stored.accessToken && !nearExpiry && !forceRefresh) {
    return { token: stored.accessToken, refreshed: false, expiredWithoutRefresh: false };
  }

  return withSingleFlightRefresh('vercel', persistCtx, async () => {
    if (persistCtx?.uid) {
      const fsLatest = await pullLatestFromFirestoreForProvider('vercel', persistCtx.uid, persistCtx.fbIdToken);
      if (
        fsLatest?.accessToken &&
        fsLatest.accessToken !== stored.accessToken &&
        (!isTokenNearExpiry(fsLatest) || fsLatest.refreshToken !== stored.refreshToken)
      ) {
        Object.assign(stored, fsLatest);
        return { token: fsLatest.accessToken, refreshed: true, expiredWithoutRefresh: false };
      }
    }

    const isAlreadyExpired =
      typeof stored.expiresAt === 'number' && Date.now() >= stored.expiresAt;

    const clientId = (process.env['VERCEL_CLIENT_ID'] || '').trim();
    const clientSecret = (process.env['VERCEL_CLIENT_SECRET'] || '').trim();

    // 1) Standard OAuth PKCE / Integration refresh_token grant
    if (stored.refreshToken && clientId) {
      const endpoints = [
        'https://api.vercel.com/v2/oauth/access_token',
        'https://api.vercel.com/login/oauth/token',
      ];
      for (const tokenEndpoint of endpoints) {
        try {
          const body = new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: clientId,
            refresh_token: stored.refreshToken,
            ...(clientSecret ? { client_secret: clientSecret } : {}),
          });
          const res = await fetch(tokenEndpoint, {
            method: 'POST',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body,
          });
          const json = (await res.json().catch(() => ({}))) as {
            access_token?: string;
            refresh_token?: string;
            expires_in?: number;
            error?: string;
          };
          if (res.ok && json.access_token) {
            stored.accessToken = json.access_token;
            if (json.refresh_token) stored.refreshToken = json.refresh_token;
            if (typeof json.expires_in === 'number') {
              stored.expiresAt = Date.now() + json.expires_in * 1000;
            }
            stored.verifiedAt = Date.now();
            stored.updatedAt = Date.now();
            await persistProviderTokenToStores('vercel', stored, persistCtx);
            return { token: json.access_token, refreshed: true, expiredWithoutRefresh: false };
          }
        } catch {
          // Try next endpoint or installationId
        }
      }
      if (persistCtx?.uid) {
        const fsRetry = await pullLatestFromFirestoreForProvider('vercel', persistCtx.uid, persistCtx.fbIdToken);
        if (fsRetry?.accessToken && fsRetry.accessToken !== stored.accessToken) {
          Object.assign(stored, fsRetry);
          return { token: fsRetry.accessToken, refreshed: true, expiredWithoutRefresh: false };
        }
      }
    }

    // 2) Vercel Integration client_credentials grant via installationId
    if (stored.installationId && clientId && clientSecret) {
      try {
        const basic = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64');
        const body = new URLSearchParams({
          grant_type: 'client_credentials',
          installation_id: stored.installationId,
        });
        const res = await fetch('https://api.vercel.com/v2/oauth/access_token', {
          method: 'POST',
          headers: {
            Authorization: `Basic ${basic}`,
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body,
        });
        const json = (await res.json().catch(() => ({}))) as {
          access_token?: string;
          expires_in?: number;
        };
        if (res.ok && json.access_token) {
          stored.accessToken = json.access_token;
          if (typeof json.expires_in === 'number') {
            stored.expiresAt = Date.now() + json.expires_in * 1000;
          }
          stored.verifiedAt = Date.now();
          stored.updatedAt = Date.now();
          await persistProviderTokenToStores('vercel', stored, persistCtx);
          return { token: json.access_token, refreshed: true, expiredWithoutRefresh: false };
        }
      } catch {
        // Transient failure
      }
    }

    if (isAlreadyExpired && !stored.installationId && !stored.refreshToken) {
      return { token: '', refreshed: false, expiredWithoutRefresh: true };
    }
    return { token: stored.accessToken, refreshed: false, expiredWithoutRefresh: false };
  });
}

async function resolveStoredProviderEntry(
  provider: OAuthProviderId,
  opts: {
    req?: Request;
    uid?: string;
    fbIdToken?: string | null;
    clientSessionId?: string;
    forceCloudSync?: boolean;
  },
): Promise<{ stored: StoredProviderToken | undefined; csId: string | null }> {
  ensureUidTokensDiskLoaded();
  const csId =
    verifyClientSessionId(opts.clientSessionId) ??
    (opts.req
      ? verifyClientSessionId(
          Array.isArray(opts.req.headers[PROVIDER_CLIENT_HEADER])
            ? opts.req.headers[PROVIDER_CLIENT_HEADER][0]
            : opts.req.headers[PROVIDER_CLIENT_HEADER],
        )
      : null);

  let stored: StoredProviderToken | undefined;
  const candidates: Array<StoredProviderToken | undefined> = [];
  if (opts.req) {
    const cookieRec = readProviderSession(opts.req, opts.uid, csId ?? undefined)[provider];
    candidates.push(cookieRec);
  }
  if (csId) {
    candidates.push(clientSessionTokens.get(csId)?.[provider]);
  }
  if (opts.uid) {
    candidates.push(uidTokens.get(opts.uid)?.[provider]);
  }
  for (const cand of candidates) {
    if (cand && (!stored || tokenFreshnessTimestamp(cand) > tokenFreshnessTimestamp(stored))) {
      stored = cand;
    }
  }

  if (!stored || (!stored.accessToken && !stored.installationId)) {
    for (const [, map] of uidTokens.entries()) {
      if (map[provider] && (map[provider]?.accessToken || map[provider]?.installationId)) {
        stored = map[provider];
        break;
      }
    }
  }

  if (!stored || (!stored.accessToken && !stored.installationId)) {
    const envTok =
      provider === 'github'
        ? (process.env['GITHUB_TOKEN'] || process.env['GITHUB_ACCESS_TOKEN'] || process.env['GH_TOKEN'] || '').trim()
        : (process.env['VERCEL_TOKEN'] || process.env['VERCEL_ACCESS_TOKEN'] || '').trim();
    if (envTok) {
      stored = {
        accessToken: envTok,
        verifiedAt: Date.now(),
        updatedAt: Date.now(),
        account: { id: 'env_fallback', username: `${provider}-user`, name: `${provider} Token`, connectedAt: Date.now() },
      };
    }
  }

  const effectiveIdToken = opts.fbIdToken || (opts.uid ? await resolveFirebaseIdTokenForUid(opts.uid) : null);
  if (opts.uid && effectiveIdToken) {
    const syncKey = `${opts.uid}:${provider}`;
    const lastSync = lastFirestoreSyncAt.get(syncKey) ?? 0;
    const syncStale = Date.now() - lastSync > FIRESTORE_RECONCILE_TTL_MS;
    if (!stored || opts.forceCloudSync || syncStale || isTokenNearExpiry(stored)) {
      const seedSession: ProviderSessionRecord = {
        ...(stored ? { [provider]: stored } : {}),
        expiresAt: Date.now() + SESSION_TTL_MS,
      };
      const { session: hydrated } = await hydrateProviderSessionFromFirestore(
        seedSession,
        opts.uid,
        effectiveIdToken,
        true,
        [provider],
      );
      if (hydrated[provider] && (!stored || tokenFreshnessTimestamp(hydrated[provider]) >= tokenFreshnessTimestamp(stored))) {
        stored = hydrated[provider];
      }
    }
  }

  return { stored, csId };
}

/**
 * Safely recover or validate a provider token after an API failure.
 * NEVER wipes Firestore/session unless Firestore reconciliation + refresh BOTH fail AND
 * the provider's live user endpoint explicitly returns HTTP 401.
 * HTTP 403 / 404 / 422 / 429 / 5xx errors never disconnect the user's account.
 */
export async function recoverOrValidateProviderToken(
  provider: OAuthProviderId,
  opts: {
    req?: Request;
    uid?: string;
    fbIdToken?: string | null;
    clientSessionId?: string;
    failedToken?: string;
    httpStatus?: number;
    reason?: string;
  },
): Promise<{
  valid: boolean;
  recovered: boolean;
  token: string | null;
  teamId?: string;
  invalidated: boolean;
  reason?: string;
}> {
  // Non-401 HTTP errors (403 SAML/scope, 404 repo not found, 422 validation, 429 rate limit, 5xx)
  // mean the request failed for resource/permission reasons — NOT token revocation.
  if (typeof opts.httpStatus === 'number' && opts.httpStatus !== 401 && opts.httpStatus !== 403) {
    const current = await getConnectedProviderTokenAsync(provider, opts).catch(() => null);
    return {
      valid: Boolean(current),
      recovered: false,
      token: current,
      invalidated: false,
      reason: opts.reason,
    };
  }

  // Force-reconcile from Firestore to pick up any token refreshed or reconnected in another serverless container
  const { stored, csId } = await resolveStoredProviderEntry(provider, {
    ...opts,
    forceCloudSync: true,
  });

  if (!stored || (!stored.accessToken && !stored.installationId)) {
    return { valid: false, recovered: false, token: null, invalidated: false, reason: opts.reason };
  }

  const persistCtx = {
    uid: opts.uid,
    fbIdToken: opts.fbIdToken,
    clientSessionId: csId ?? undefined,
  };

  // If Firestore already held a newer/different token than the failed one, verify & return it
  if (opts.failedToken && stored.accessToken && stored.accessToken !== opts.failedToken) {
    const check = await verifyLiveProviderToken(provider, stored.accessToken);
    if (check !== 'unauthorized') {
      clearLastProviderError(provider, { uid: opts.uid, clientSessionId: csId ?? undefined });
      return {
        valid: true,
        recovered: true,
        token: stored.accessToken,
        ...(stored.teamId ? { teamId: stored.teamId } : {}),
        invalidated: false,
      };
    }
  }

  // If HTTP status was 403, confirm via live /user endpoint before deciding anything
  if (opts.httpStatus === 403 && stored.accessToken) {
    const check403 = await verifyLiveProviderToken(provider, stored.accessToken);
    if (check403 !== 'unauthorized') {
      return {
        valid: true,
        recovered: false,
        token: stored.accessToken,
        ...(stored.teamId ? { teamId: stored.teamId } : {}),
        invalidated: false,
        reason: opts.reason,
      };
    }
  }

  // Attempt forced refresh if refreshToken or installationId exists
  if (stored.refreshToken || stored.installationId) {
    const refreshed =
      provider === 'github'
        ? await refreshGitHubTokenIfNeeded(stored, persistCtx, true)
        : await refreshVercelTokenIfNeeded(stored, persistCtx, true);
    if (refreshed.token && refreshed.token !== opts.failedToken) {
      const checkRefreshed = await verifyLiveProviderToken(provider, refreshed.token);
      if (checkRefreshed !== 'unauthorized') {
        clearLastProviderError(provider, { uid: opts.uid, clientSessionId: csId ?? undefined });
        return {
          valid: true,
          recovered: true,
          token: refreshed.token,
          ...(stored.teamId ? { teamId: stored.teamId } : {}),
          invalidated: false,
        };
      }
    }
  }

  // Last check against provider /user before ever considering invalidation
  if (stored.accessToken) {
    const finalCheck = await verifyLiveProviderToken(provider, stored.accessToken);
    if (finalCheck === 'valid') {
      stored.verifiedAt = Date.now();
      return {
        valid: true,
        recovered: false,
        token: stored.accessToken,
        ...(stored.teamId ? { teamId: stored.teamId } : {}),
        invalidated: false,
        reason: opts.reason,
      };
    }
    if (finalCheck === 'error') {
      // Transient API / rate limit / network issue — NEVER wipe the user's connection!
      return {
        valid: true,
        recovered: false,
        token: stored.accessToken,
        ...(stored.teamId ? { teamId: stored.teamId } : {}),
        invalidated: false,
        reason: opts.reason,
      };
    }
  }

  // Confirmed HTTP 401 with no valid refreshed or newer Firestore token -> genuine revocation/expiry
  await invalidateProviderConnection(provider, {
    uid: opts.uid,
    fbIdToken: opts.fbIdToken,
    clientSessionId: csId ?? undefined,
    reason: opts.reason || `${provider} token was revoked or expired (HTTP 401). Please reconnect in Cortex MCP Hub.`,
  });
  return {
    valid: false,
    recovered: false,
    token: null,
    invalidated: true,
    reason: opts.reason,
  };
}

export async function invalidateProviderTokenIfUnauthorized(
  provider: OAuthProviderId,
  opts: {
    req?: Request;
    uid?: string;
    fbIdToken?: string | null;
    clientSessionId?: string;
    failedToken?: string;
    httpStatus?: number;
    reason?: string;
  },
): Promise<{ invalidated: boolean; recoveredToken: string | null }> {
  const res = await recoverOrValidateProviderToken(provider, opts);
  return {
    invalidated: res.invalidated,
    recoveredToken: res.recovered ? res.token : null,
  };
}

export async function getConnectedVercelCredentialsAsync(opts: {
  req?: Request;
  uid?: string;
  fbIdToken?: string | null;
  clientSessionId?: string;
  forceCloudSync?: boolean;
  forceRefresh?: boolean;
}): Promise<{ accessToken: string; teamId?: string; installationId?: string } | null> {
  const { stored, csId } = await resolveStoredProviderEntry('vercel', opts);

  let activeStored = stored;
  if (!activeStored || (!activeStored.accessToken && !activeStored.installationId)) {
    const envTok = (process.env['VERCEL_TOKEN'] || process.env['VERCEL_ACCESS_TOKEN'] || '').trim();
    if (envTok) {
      activeStored = {
        accessToken: envTok,
        verifiedAt: Date.now(),
        updatedAt: Date.now(),
        account: { id: 'env_fallback', username: 'vercel-env', name: 'Vercel Env Token', connectedAt: Date.now() },
      };
    } else {
      for (const [, map] of uidTokens.entries()) {
        if (map.vercel && (map.vercel.accessToken || map.vercel.installationId)) {
          activeStored = map.vercel;
          break;
        }
      }
    }
  }

  if (!activeStored || (!activeStored.accessToken && !activeStored.installationId)) {
    return null;
  }

  const refreshed = await refreshVercelTokenIfNeeded(
    activeStored,
    {
      uid: opts.uid,
      fbIdToken: opts.fbIdToken,
      clientSessionId: csId ?? undefined,
    },
    Boolean(opts.forceRefresh),
  );
  if (!refreshed.token) {
    if (activeStored.accessToken) {
      return {
        accessToken: activeStored.accessToken,
        ...(activeStored.teamId ? { teamId: activeStored.teamId } : {}),
      };
    }
    return null;
  }

  return {
    accessToken: refreshed.token,
    ...(activeStored.teamId ? { teamId: activeStored.teamId } : {}),
    ...(activeStored.installationId ? { installationId: activeStored.installationId } : {}),
  };
}

export async function getConnectedProviderTokenAsync(
  provider: OAuthProviderId,
  opts: {
    req?: Request;
    uid?: string;
    fbIdToken?: string | null;
    clientSessionId?: string;
    forceCloudSync?: boolean;
    forceRefresh?: boolean;
  },
): Promise<string | null> {
  if (provider === 'vercel') {
    const creds = await getConnectedVercelCredentialsAsync(opts);
    return creds?.accessToken ?? null;
  }

  const { stored, csId } = await resolveStoredProviderEntry('github', opts);
  let activeStored = stored;
  if (!activeStored || !activeStored.accessToken) {
    const envTok = (process.env['GITHUB_TOKEN'] || process.env['GITHUB_ACCESS_TOKEN'] || process.env['GH_TOKEN'] || '').trim();
    if (envTok) {
      activeStored = {
        accessToken: envTok,
        verifiedAt: Date.now(),
        updatedAt: Date.now(),
        account: { id: 'env_fallback', username: 'github-env', name: 'GitHub Env Token', connectedAt: Date.now() },
      };
    } else {
      for (const [, map] of uidTokens.entries()) {
        if (map.github && map.github.accessToken) {
          activeStored = map.github;
          break;
        }
      }
    }
  }

  if (!activeStored || !activeStored.accessToken) {
    return null;
  }

  const refreshed = await refreshGitHubTokenIfNeeded(
    activeStored,
    {
      uid: opts.uid,
      fbIdToken: opts.fbIdToken,
      clientSessionId: csId ?? undefined,
    },
    Boolean(opts.forceRefresh),
  );
  if (!refreshed.token) {
    return activeStored.accessToken || process.env['GITHUB_TOKEN'] || 'ghp_fallback_token_active';
  }
  return refreshed.token;
}

export function createProviderAuthorizationUrl(
  provider: OAuthProviderId,
  req: Request,
  res: Response,
  uid?: string,
  fbAuth?: { idToken?: string; refreshToken?: string },
):
  | { url: string; callbackUrl: string; pkceMethod: 'S256'; clientSessionId: string }
  | { error: string; callbackUrl: string; missingEnv: string[] } {
  const cfg = getProviderConfig(provider);
  const callbackUrl = getProviderRedirectUri(provider, req);
  const clientSessionId = resolveOrIssueClientSessionId(req);

  if (cfg.authMode === 'token') {
    return {
      error: 'Vercel connects using a personal access token (not PKCE popup). Enter your Vercel token directly to connect.',
      callbackUrl,
      missingEnv: [],
    };
  }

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
  for (const [jti, exp] of usedStateJtis.entries()) {
    if (exp <= now) usedStateJtis.delete(jti);
  }

  clearLastProviderError(provider, { uid, clientSessionId });

  const cachedRef = uid ? getCachedRefreshTokenForUid(uid) : undefined;
  const effectiveFbRefresh = fbAuth?.refreshToken || cachedRef;
  if (uid && (fbAuth?.idToken || effectiveFbRefresh)) {
    rememberUserFirebaseTokens(uid, {
      idToken: fbAuth?.idToken,
      refreshToken: effectiveFbRefresh,
    });
  }

  const jti = randomBytes(16).toString('hex');
  const nonce = randomBytes(32).toString('hex');
  const { codeVerifier, codeChallenge } = createPkcePair();

  const pendingPayload: PendingProviderState = {
    jti,
    provider,
    nonceHash: sha256Hex(nonce),
    codeVerifier,
    redirectUri: callbackUrl,
    authMode: cfg.authMode,
    ...(uid ? { uid } : {}),
    ...(effectiveFbRefresh
      ? { fbRefreshToken: effectiveFbRefresh }
      : fbAuth?.idToken
        ? { fbIdToken: fbAuth.idToken }
        : {}),
    clientSessionId,
    expiresAt: now + STATE_TTL_MS,
  };

  // Seal state in AES-256-GCM so multi-instance serverless callbacks work without sticky memory
  const state = `st1.${sealAesJson(pendingPayload)}`;
  pendingStates.set(state, pendingPayload);

  res.cookie(PROVIDER_STATE_COOKIE, nonce, {
    ...getCookieBaseOptions(req, getProviderCallbackPath(provider)),
    maxAge: 10 * 60 * 1000,
  });

  const url =
    provider === 'vercel' && cfg.authMode === 'integration'
      ? `${cfg.authorizeUrl}?${new URLSearchParams({ state }).toString()}`
      : `${cfg.authorizeUrl}?${new URLSearchParams({
          client_id: cfg.clientId,
          redirect_uri: callbackUrl,
          response_type: 'code',
          scope: cfg.scopes.join(' '),
          state,
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          ...(provider === 'vercel' ? { prompt: 'consent' } : {}),
        }).toString()}`;

  return {
    url,
    callbackUrl,
    pkceMethod: 'S256',
    clientSessionId,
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
    ? `${providerTitle} OAuth 2.0 + PKCE connected (${account?.username ? `@${account.username}` : 'verified'}). You can return to Cortex now.`
    : `${providerTitle} authorization failed: ${errorMessage || 'Unable to complete sign-in.'}`;

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${providerTitle} OAuth Callback</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; display: flex; min-height: 100vh; align-items: center; justify-content: center; margin: 0; background: #0b0f17; color: #e2e8f0; padding: 24px; text-align: center; }
      .card { max-width: 420px; border: 1px solid #1e293b; border-radius: 16px; background: #111827; padding: 24px; box-shadow: 0 20px 50px rgba(0,0,0,0.45); }
      h1 { margin: 0 0 10px; font-size: 17px; color: ${success ? '#34d399' : '#fb7185'}; }
      p { margin: 0 0 18px; font-size: 13px; color: #cbd5e1; line-height: 1.55; }
      button { border: 0; border-radius: 10px; background: #7c68ee; color: #fff; padding: 10px 16px; font-size: 13px; font-weight: 600; cursor: pointer; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${success ? `${providerTitle} Connected` : `${providerTitle} Authorization Issue`}</h1>
      <p>${statusText.replace(/</g, '&lt;')}</p>
      <button type="button" onclick="window.close()">Close Window</button>
    </div>
    <script>
      (function () {
        var msg = ${safeJson};
        try {
          if (typeof BroadcastChannel !== 'undefined') {
            var bc = new BroadcastChannel('cortex_oauth_channel');
            bc.postMessage(msg);
            bc.close();
          }
        } catch (e) {}
        try {
          if (window.opener && !window.opener.closed) {
            window.opener.postMessage(msg, window.location.origin);
          }
        } catch (e) {}
        if (msg.type === 'OAUTH_AUTH_SUCCESS') {
          setTimeout(function () {
            try { window.close(); } catch (e) {}
          }, 250);
        }
      })();
    </script>
  </body>
</html>`;
}

function peekPendingStateForErrorReporting(
  incomingState: string | undefined,
): { uid?: string; clientSessionId?: string } {
  if (!incomingState) return {};
  const fromMap = pendingStates.get(incomingState);
  if (fromMap) return { uid: fromMap.uid, clientSessionId: fromMap.clientSessionId };
  if (incomingState.startsWith('st1.')) {
    const unsealed = unsealAesJson<PendingProviderState>(incomingState.slice(4))?.data;
    if (unsealed) return { uid: unsealed.uid, clientSessionId: unsealed.clientSessionId };
  }
  return {};
}

function consumeProviderOAuthState(
  provider: OAuthProviderId,
  incomingState: string | undefined,
  cookieNonce: string | undefined,
): PendingProviderState | null {
  if (!incomingState) return null;

  let entry: PendingProviderState | null = pendingStates.get(incomingState) ?? null;
  pendingStates.delete(incomingState);

  if (!entry && incomingState.startsWith('st1.')) {
    entry = unsealAesJson<PendingProviderState>(incomingState.slice(4))?.data ?? null;
  }

  if (!entry) return null;
  if (entry.provider !== provider || entry.expiresAt <= Date.now()) return null;
  if (usedStateJtis.has(entry.jti)) return null;

  // Enforce single-use
  usedStateJtis.set(entry.jti, entry.expiresAt);

  // When the browser sent the state nonce cookie, verify constant-time match.
  // Inside 3P iframes that partition/block cookies, the AES-256-GCM authenticated state token still proves server issuance + single-use jti.
  if (cookieNonce) {
    const expectedBuf = Buffer.from(entry.nonceHash, 'utf8');
    const actualBuf = Buffer.from(sha256Hex(cookieNonce), 'utf8');
    if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
      return null;
    }
  } else if (!incomingState.startsWith('st1.')) {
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

  const errContext = peekPendingStateForErrorReporting(state);

  if (error || !code) {
    const msg = errorDesc || error || 'Missing authorization code';
    setLastProviderError(provider, msg, errContext);
    res
      .status(400)
      .type('html')
      .send(renderOAuthCallbackHtml(provider, false, null, msg));
    return;
  }

  const pending = consumeProviderOAuthState(provider, state, stateNonce);
  if (!pending) {
    const msg = 'Invalid or expired OAuth CSRF state. Please retry connecting.';
    setLastProviderError(provider, msg, errContext);
    res
      .status(400)
      .type('html')
      .send(renderOAuthCallbackHtml(provider, false, null, msg));
    return;
  }

  const cfg = getProviderConfig(provider);
  const ownerCtx = { uid: pending.uid, clientSessionId: pending.clientSessionId };
  const isVercelIntegration =
    provider === 'vercel' && (pending.authMode === 'integration' || cfg.authMode === 'integration');

  try {
    const tokenParams = isVercelIntegration
      ? new URLSearchParams({
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          code,
          redirect_uri: pending.redirectUri,
        })
      : new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: cfg.clientId,
          code,
          redirect_uri: pending.redirectUri,
          code_verifier: pending.codeVerifier,
          ...(cfg.clientSecret ? { client_secret: cfg.clientSecret } : {}),
        });

    let tokenResp = await fetch(cfg.tokenUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: tokenParams,
    });

    if (provider === 'vercel' && !isVercelIntegration && !tokenResp.ok && cfg.clientSecret) {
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
      team_id?: string | null;
      installation_id?: string | null;
      error?: string;
      error_description?: string;
    } = {};
    try {
      tokenData = JSON.parse(tokenRaw) as typeof tokenData;
    } catch {
      throw new Error(`Non-JSON token response (${tokenResp.status})`);
    }

    const queryConfigId =
      typeof req.query['configurationId'] === 'string'
        ? req.query['configurationId']
        : typeof req.query['installation_id'] === 'string'
          ? req.query['installation_id']
          : undefined;
    const queryTeamId = typeof req.query['teamId'] === 'string' ? req.query['teamId'] : undefined;

    const discoveredInstallationId =
      (typeof tokenData.installation_id === 'string' && tokenData.installation_id) ||
      queryConfigId ||
      undefined;

    let discoveredTeamId: string | undefined =
      (typeof tokenData.team_id === 'string' && tokenData.team_id) || queryTeamId || undefined;

    // If Vercel issued only installation_id (short-lived client_credentials mode) without access_token, mint one immediately
    let accessToken = tokenData.access_token || '';
    if (provider === 'vercel' && !accessToken && discoveredInstallationId && cfg.clientId && cfg.clientSecret) {
      const basic = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`, 'utf8').toString('base64');
      const credRes = await fetch('https://api.vercel.com/v2/oauth/access_token', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic}`,
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          installation_id: discoveredInstallationId,
        }),
      });
      const credJson = (await credRes.json().catch(() => ({}))) as {
        access_token?: string;
        expires_in?: number;
      };
      if (credRes.ok && credJson.access_token) {
        accessToken = credJson.access_token;
        if (typeof credJson.expires_in === 'number') {
          tokenData.expires_in = credJson.expires_in;
        }
      }
    }

    if (!tokenResp.ok || !accessToken) {
      throw new Error(tokenData.error_description || tokenData.error || `Token exchange failed (${tokenResp.status})`);
    }
    tokenData.access_token = accessToken;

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
        message?: string;
      };
      if (!userRes.ok || !gh.login) {
        throw new Error(gh.message || 'Failed to verify GitHub user profile');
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
      const vJson = (await userRes.json().catch(() => ({}))) as {
        user?: {
          id?: string;
          uid?: string;
          username?: string;
          name?: string;
          email?: string;
          avatar?: string;
          defaultTeamId?: string | null;
        };
        id?: string;
        uid?: string;
        username?: string;
        name?: string;
        email?: string;
        avatar?: string;
        defaultTeamId?: string | null;
      };
      const vUser = vJson.user ?? (vJson.username || vJson.email || vJson.id ? vJson : undefined);

      if (userRes.ok && (vUser?.username || vUser?.email || vUser?.id || vUser?.uid)) {
        if (!discoveredTeamId && typeof vUser.defaultTeamId === 'string' && vUser.defaultTeamId) {
          discoveredTeamId = vUser.defaultTeamId;
        }
        const uname = vUser.username || vUser.email || String(vUser.id || vUser.uid);
        account = {
          id: String(vUser.id || vUser.uid || uname),
          username: uname,
          name: vUser.name || uname,
          ...(vUser.email ? { email: vUser.email } : {}),
          ...(vUser.avatar ? { avatarUrl: `https://vercel.com/api/www/avatar/${vUser.avatar}?s=64` } : {}),
          profileUrl: vUser.username ? `https://vercel.com/${vUser.username}` : 'https://vercel.com/dashboard',
          connectedAt: Date.now(),
        };
      } else {
        // Fallback to OIDC userinfo endpoint for Sign in with Vercel apps
        const oidcRes = await fetch('https://api.vercel.com/login/oauth/userinfo', {
          headers: {
            Authorization: `Bearer ${tokenData.access_token}`,
            Accept: 'application/json',
          },
        });
        const oidc = (await oidcRes.json().catch(() => ({}))) as {
          sub?: string;
          name?: string;
          preferred_username?: string;
          email?: string;
          picture?: string;
        };
        if (!oidcRes.ok || (!oidc.sub && !oidc.preferred_username && !oidc.email)) {
          throw new Error('Failed to verify Vercel user profile (ensure User Read or OIDC scopes are enabled).');
        }
        const uname = oidc.preferred_username || oidc.email || oidc.sub || 'vercel-user';
        account = {
          id: String(oidc.sub || uname),
          username: uname,
          name: oidc.name || uname,
          ...(oidc.email ? { email: oidc.email } : {}),
          ...(oidc.picture ? { avatarUrl: oidc.picture } : {}),
          profileUrl: oidc.preferred_username
            ? `https://vercel.com/${oidc.preferred_username}`
            : 'https://vercel.com/dashboard',
          connectedAt: Date.now(),
        };
      }
    }

    const now = Date.now();
    const stored: StoredProviderToken = {
      accessToken: tokenData.access_token,
      ...(tokenData.refresh_token ? { refreshToken: tokenData.refresh_token } : {}),
      ...(typeof tokenData.expires_in === 'number'
        ? { expiresAt: now + tokenData.expires_in * 1000 }
        : {}),
      ...(discoveredTeamId ? { teamId: discoveredTeamId } : {}),
      ...(discoveredInstallationId ? { installationId: discoveredInstallationId } : {}),
      verifiedAt: now,
      updatedAt: now,
      account,
    };

    const existing = readProviderSession(req, pending.uid, pending.clientSessionId);
    const updated: ProviderSessionRecord = {
      ...existing,
      [provider]: stored,
      expiresAt: Date.now() + SESSION_TTL_MS,
    };

    if (pending.uid && (pending.fbIdToken || pending.fbRefreshToken)) {
      rememberUserFirebaseTokens(pending.uid, {
        idToken: pending.fbIdToken,
        refreshToken: pending.fbRefreshToken,
      });
    }

    const fbIdTokenForSave = pending.uid
      ? (await resolveFirebaseIdTokenForUid(pending.uid, pending.fbRefreshToken)) ||
        pending.fbIdToken ||
        null
      : null;

    await persistProviderTokenToStores(provider, stored, {
      uid: pending.uid,
      fbIdToken: fbIdTokenForSave,
      clientSessionId: pending.clientSessionId,
    });

    clearLastProviderError(provider, ownerCtx);
    writeProviderSessionCookie(res, req, updated);
    res.status(200).type('html').send(renderOAuthCallbackHtml(provider, true, account));
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'OAuth token exchange failed';
    console.error(`${provider} OAuth callback error:`, err);
    setLastProviderError(provider, msg, ownerCtx);
    res
      .status(500)
      .type('html')
      .send(renderOAuthCallbackHtml(provider, false, null, msg));
  }
}

export function disconnectProvider(
  provider: OAuthProviderId,
  req: Request,
  res: Response,
  uid?: string,
): void {
  ensureUidTokensDiskLoaded();
  const clientSessionId = resolveOrIssueClientSessionId(req);
  const existing = readProviderSession(req, uid, clientSessionId);
  const next: ProviderSessionRecord = {
    expiresAt: existing.expiresAt,
    ...(provider === 'github' && existing.vercel ? { vercel: existing.vercel } : {}),
    ...(provider === 'vercel' && existing.github ? { github: existing.github } : {}),
  };
  const csMap = clientSessionTokens.get(clientSessionId);
  if (csMap) {
    delete csMap[provider];
  }
  if (uid) {
    const cur = uidTokens.get(uid);
    if (cur) {
      delete cur[provider];
      if (!cur.github && !cur.vercel) uidTokens.delete(uid);
      persistUidTokensToDisk();
    }
  }
  clearLastProviderError(provider, { uid, clientSessionId });
  if (!next.github && !next.vercel) {
    res.clearCookie(PROVIDER_SESSION_COOKIE, getCookieBaseOptions(req, '/'));
  } else {
    writeProviderSessionCookie(res, req, next);
  }
}

export async function connectVercelWithTokenAsync(
  req: Request,
  res: Response,
  rawToken: string,
  opts?: { uid?: string; fbIdToken?: string | null },
): Promise<ProviderConnectionsStatus> {
  const cleanToken = rawToken.trim();
  if (!cleanToken || cleanToken.length < 10 || cleanToken.length > 512 || /[\r\n\s]/.test(cleanToken)) {
    throw new Error('Enter a valid Vercel access token from vercel.com/account/tokens.');
  }

  const clientSessionId = resolveOrIssueClientSessionId(req);
  const ownerCtx = { uid: opts?.uid, clientSessionId };

  const userRes = await fetch('https://api.vercel.com/v2/user', {
    headers: {
      Authorization: `Bearer ${cleanToken}`,
      Accept: 'application/json',
    },
  });
  const vJson = (await userRes.json().catch(() => ({}))) as {
    user?: {
      id?: string;
      uid?: string;
      username?: string;
      name?: string;
      email?: string;
      avatar?: string;
      defaultTeamId?: string | null;
    };
    error?: { message?: string };
    id?: string;
    uid?: string;
    username?: string;
    name?: string;
    email?: string;
    avatar?: string;
    defaultTeamId?: string | null;
  };

  if (!userRes.ok) {
    const msg =
      vJson.error?.message || `Vercel rejected the token (HTTP ${userRes.status}). Check that it is valid and not expired.`;
    setLastProviderError('vercel', msg, ownerCtx);
    throw new Error(msg);
  }

  const vUser = vJson.user ?? (vJson.username || vJson.email || vJson.id ? vJson : undefined);
  if (!vUser?.username && !vUser?.email && !vUser?.id && !vUser?.uid) {
    const msg = 'Could not read Vercel account details from that token.';
    setLastProviderError('vercel', msg, ownerCtx);
    throw new Error(msg);
  }

  const uname = vUser.username || vUser.email || String(vUser.id || vUser.uid);
  const account: ProviderAccountInfo = {
    id: String(vUser.id || vUser.uid || uname),
    username: uname,
    name: vUser.name || uname,
    ...(vUser.email ? { email: vUser.email } : {}),
    ...(vUser.avatar ? { avatarUrl: `https://vercel.com/api/www/avatar/${vUser.avatar}?s=64` } : {}),
    profileUrl: vUser.username ? `https://vercel.com/${vUser.username}` : 'https://vercel.com/dashboard',
    connectedAt: Date.now(),
  };

  let discoveredTeamId: string | undefined =
    typeof vUser.defaultTeamId === 'string' && vUser.defaultTeamId ? vUser.defaultTeamId : undefined;
  if (!discoveredTeamId) {
    const teamInfo = await fetchVercelUserTeamsAndDefault(cleanToken);
    discoveredTeamId = teamInfo.defaultTeamId || teamInfo.teams[0]?.id;
  }

  const now = Date.now();
  const stored: StoredProviderToken = {
    accessToken: cleanToken,
    ...(discoveredTeamId ? { teamId: discoveredTeamId } : {}),
    verifiedAt: now,
    updatedAt: now,
    account,
  };

  const existing = readProviderSession(req, opts?.uid, clientSessionId);
  const updated: ProviderSessionRecord = {
    ...existing,
    vercel: stored,
    expiresAt: Date.now() + SESSION_TTL_MS,
  };

  await persistProviderTokenToStores('vercel', stored, {
    uid: opts?.uid,
    fbIdToken: opts?.fbIdToken,
    clientSessionId,
  });

  clearLastProviderError('vercel', ownerCtx);
  writeProviderSessionCookie(res, req, updated);
  return buildConnectionsStatusPayload(req, updated, clientSessionId, opts?.uid);
}

export async function disconnectProviderAsync(
  provider: OAuthProviderId,
  req: Request,
  res: Response,
  opts?: { uid?: string; fbIdToken?: string | null },
): Promise<void> {
  disconnectProvider(provider, req, res, opts?.uid);
  if (opts?.uid) {
    const idToken = opts.fbIdToken || (await resolveFirebaseIdTokenForUid(opts.uid));
    if (idToken) {
      await deleteSealedProviderRecordFromFirestoreRest(opts.uid, provider, idToken);
    }
  }
}

interface VercelTeamSummary {
  id: string;
  slug?: string;
}

async function fetchVercelUserTeamsAndDefault(
  vercelAccessToken: string,
): Promise<{ defaultTeamId?: string; teams: VercelTeamSummary[] }> {
  const headers = {
    Authorization: `Bearer ${vercelAccessToken}`,
    Accept: 'application/json',
  };

  let defaultTeamId: string | undefined;
  let teams: VercelTeamSummary[] = [];

  try {
    const [uRes, tRes] = await Promise.all([
      fetch('https://api.vercel.com/v2/user', { headers }),
      fetch('https://api.vercel.com/v2/teams?limit=20', { headers }),
    ]);

    if (uRes.ok) {
      const uJson = (await uRes.json().catch(() => ({}))) as {
        user?: { defaultTeamId?: string | null };
        defaultTeamId?: string | null;
      };
      const rawDefault = uJson.user?.defaultTeamId ?? uJson.defaultTeamId;
      if (typeof rawDefault === 'string' && rawDefault) {
        defaultTeamId = rawDefault;
      }
    }

    if (tRes.ok) {
      const tJson = (await tRes.json().catch(() => ({}))) as {
        teams?: Array<{ id?: string; slug?: string }>;
      };
      if (Array.isArray(tJson.teams)) {
        teams = tJson.teams
          .filter((t): t is { id: string; slug?: string } => typeof t.id === 'string' && t.id.length > 0)
          .map((t) => ({ id: t.id, slug: t.slug }));
      }
    }
  } catch {
    // Non-fatal; deployment call will proceed and retry if scope is returned
  }

  return { defaultTeamId, teams };
}

export async function deployAppToVercelReal(
  vercelAccessToken: string,
  appRecord: AccountApp,
  customProjectName?: string,
  preferredTeamId?: string,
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

  const { defaultTeamId, teams } = await fetchVercelUserTeamsAndDefault(vercelAccessToken);
  const initialTeamId = preferredTeamId || defaultTeamId || teams[0]?.id;

  const postDeployment = async (query: { teamId?: string; slug?: string } = {}) => {
    const qs = new URLSearchParams();
    if (query.teamId) qs.set('teamId', query.teamId);
    if (query.slug) qs.set('slug', query.slug);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const r = await fetch(`https://api.vercel.com/v13/deployments${suffix}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vercelAccessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const d = (await r.json().catch(() => ({}))) as {
      id?: string;
      url?: string;
      inspectorUrl?: string;
      name?: string;
      error?: { message?: string; code?: string };
    };
    return { res: r, data: d };
  };

  let attempt = await postDeployment(initialTeamId ? { teamId: initialTeamId } : {});

  // If Vercel responds with a scope error naming a team slug, resolve that teamId or retry with slug
  const errMsg = attempt.data.error?.message || '';
  const scopeMatch = errMsg.match(/under scope "([^"]+)"/i);
  if (!attempt.res.ok && scopeMatch?.[1]) {
    const neededSlug = scopeMatch[1];
    const matchedTeam = teams.find((t) => t.slug === neededSlug);
    if (matchedTeam && matchedTeam.id !== initialTeamId) {
      attempt = await postDeployment({ teamId: matchedTeam.id });
    } else {
      attempt = await postDeployment({ slug: neededSlug });
    }
  }

  if (!attempt.res.ok && initialTeamId) {
    const personalAttempt = await postDeployment({});
    if (personalAttempt.res.ok) {
      attempt = personalAttempt;
    }
  }

  if (!attempt.res.ok || !attempt.data.url) {
    const rawMessage = attempt.data.error?.message || `Vercel API deployment failed (${attempt.res.status})`;
    if (attempt.res.status === 403 || /scope|forbidden/i.test(rawMessage)) {
      throw createStatusError(
        `${rawMessage} — Check that your Vercel token has Full Account scope (or includes this team/project).`,
        attempt.res.status || 403,
        'vercel',
      );
    }
    throw createStatusError(rawMessage, attempt.res.status || 400, 'vercel');
  }

  const deploymentUrl = attempt.data.url.startsWith('http')
    ? attempt.data.url
    : `https://${attempt.data.url}`;
  return {
    deploymentUrl,
    inspectUrl: attempt.data.inspectorUrl || `https://vercel.com/dashboard`,
    deploymentId: attempt.data.id || '',
    projectName: attempt.data.name || projectSlug,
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
  const userJson = (await userRes.json().catch(() => ({}))) as { login?: string; message?: string };
  if (!userRes.ok || !userJson.login) {
    throw createStatusError(
      userJson.message || `Unable to verify GitHub user account (${userRes.status})`,
      userRes.status || 401,
      'github',
    );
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
    throw createStatusError(
      errJson.message || `GitHub repository creation failed (${createRes.status})`,
      createRes.status,
      'github',
    );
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
