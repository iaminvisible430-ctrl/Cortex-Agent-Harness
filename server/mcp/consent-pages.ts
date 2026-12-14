import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ConsentDesignMode,
  ConsentThemeMode,
  CustomConsentPage,
  CustomConsentPageInput,
} from '../../shared/types.ts';
import {
  deleteConsentPageFromFirestoreRest,
  getPublicConsentPageFromFirestoreRest,
  listConsentPagesFromFirestoreRest,
  resolveFirebaseIdTokenForUid,
  saveConsentPageToFirestoreRest,
} from './firestore-rest.ts';

const CONSENT_PAGES_STORE_PATH = path.join('/tmp', 'cortex-consent-pages.json');

interface GlobalConsentState {
  byOwner?: Map<string, Map<string, CustomConsentPage>>;
  byId?: Map<string, CustomConsentPage>;
}

const g = globalThis as unknown as { __cortexConsentPagesState?: GlobalConsentState };
if (!g.__cortexConsentPagesState) {
  g.__cortexConsentPagesState = {};
}
const state = g.__cortexConsentPagesState;

function ensureMaps(): {
  byOwner: Map<string, Map<string, CustomConsentPage>>;
  byId: Map<string, CustomConsentPage>;
} {
  if (!state.byOwner || !state.byId) {
    state.byOwner = new Map();
    state.byId = new Map();
    try {
      if (fs.existsSync(CONSENT_PAGES_STORE_PATH)) {
        const raw = JSON.parse(fs.readFileSync(CONSENT_PAGES_STORE_PATH, 'utf8')) as Record<
          string,
          CustomConsentPage[]
        >;
        for (const [uid, list] of Object.entries(raw)) {
          if (!Array.isArray(list)) continue;
          const m = new Map<string, CustomConsentPage>();
          for (const item of list) {
            if (item?.id) {
              m.set(item.id, item);
              state.byId.set(item.id, item);
            }
          }
          state.byOwner.set(uid, m);
        }
      }
    } catch {
      // Ignore ephemeral disk read errors
    }
  }
  return { byOwner: state.byOwner, byId: state.byId };
}

function persistMaps(): void {
  try {
    const { byOwner } = ensureMaps();
    const out: Record<string, CustomConsentPage[]> = {};
    for (const [uid, map] of byOwner.entries()) {
      out[uid] = [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    }
    fs.writeFileSync(CONSENT_PAGES_STORE_PATH, JSON.stringify(out, null, 2), 'utf8');
  } catch {
    // Ignore read-only environments
  }
}

function sanitizeSafeImageUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const val = raw.trim();
  if (!val) return undefined;
  if (val.startsWith('data:')) {
    // Allow only non-SVG raster data URLs up to 145KB for security and Firestore doc bounds
    if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(val) && val.length <= 145000) {
      return val;
    }
    return undefined;
  }
  try {
    const parsed = new URL(val);
    if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'))) {
      return val.slice(0, 2048);
    }
  } catch {
    // Ignore invalid URL
  }
  return undefined;
}

function sanitizeSafeLinkUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const val = raw.trim();
  if (!val) return undefined;
  try {
    const parsed = new URL(val);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return val.slice(0, 512);
    }
  } catch {
    // Ignore invalid URL
  }
  return undefined;
}

function sanitizeHexColor(raw: unknown): string {
  if (typeof raw === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(raw.trim())) {
    return raw.trim();
  }
  return '#7C68EE';
}

function sanitizeStringArray(raw: unknown, maxItems = 20, maxLen = 200): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
    .slice(0, maxItems)
    .map((s) => s.slice(0, maxLen));
}

function sanitizeRedirectUris(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const valid: string[] = [];
  for (const item of raw) {
    const s = String(item ?? '').trim();
    if (!s) continue;
    try {
      const parsed = new URL(s);
      if (
        parsed.protocol === 'https:' ||
        (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'))
      ) {
        valid.push(s.slice(0, 512));
      }
    } catch {
      // Skip invalid URLs
    }
    if (valid.length >= 20) break;
  }
  return valid;
}

export async function listConsentPagesForUserAsync(
  uid: string,
  firebaseIdToken?: string | null,
): Promise<CustomConsentPage[]> {
  const { byOwner, byId } = ensureMaps();
  let userMap = byOwner.get(uid);
  if (!userMap) {
    userMap = new Map();
    byOwner.set(uid, userMap);
  }
  const idToken = firebaseIdToken || (await resolveFirebaseIdTokenForUid(uid));
  if (idToken) {
    const fsPages = await listConsentPagesFromFirestoreRest(uid, idToken);
    for (const page of fsPages) {
      const existing = userMap.get(page.id);
      if (!existing || page.updatedAt >= existing.updatedAt) {
        userMap.set(page.id, { ...page, ownerId: uid });
        byId.set(page.id, { ...page, ownerId: uid });
      }
    }
    if (fsPages.length > 0) persistMaps();
  }
  return [...userMap.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getConsentPageByIdAsync(
  consentId: string,
  opts?: { uid?: string; firebaseIdToken?: string | null },
): Promise<CustomConsentPage | null> {
  const cleanId = consentId.replace(/[^a-zA-Z0-9_-]/g, '').trim();
  if (!cleanId) return null;
  const { byOwner, byId } = ensureMaps();

  const local = byId.get(cleanId);
  if (local) return local;

  if (opts?.uid) {
    const ownerList = await listConsentPagesForUserAsync(opts.uid, opts.firebaseIdToken);
    const matched = ownerList.find((p) => p.id === cleanId);
    if (matched) return matched;
  }

  const publicFromFs = await getPublicConsentPageFromFirestoreRest(cleanId);
  if (publicFromFs) {
    byId.set(publicFromFs.id, publicFromFs);
    if (publicFromFs.ownerId) {
      let ownerMap = byOwner.get(publicFromFs.ownerId);
      if (!ownerMap) {
        ownerMap = new Map();
        byOwner.set(publicFromFs.ownerId, ownerMap);
      }
      ownerMap.set(publicFromFs.id, publicFromFs);
    }
    persistMaps();
    return publicFromFs;
  }

  return null;
}

export async function saveConsentPageForUserAsync(
  uid: string,
  input: CustomConsentPageInput,
  firebaseIdToken?: string | null,
): Promise<{ page: CustomConsentPage; syncedToCloud: boolean }> {
  const name = String(input.name ?? '').trim().slice(0, 120);
  if (!name) {
    throw new Error('Application name is required for a PKCE consent page.');
  }

  const { byOwner, byId } = ensureMaps();
  let userMap = byOwner.get(uid);
  if (!userMap) {
    userMap = new Map();
    byOwner.set(uid, userMap);
  }

  const now = Date.now();
  const cleanId = input.id
    ? input.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120)
    : `cp_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const existing = userMap.get(cleanId);

  const themeMode: ConsentThemeMode =
    input.themeMode === 'dark' || input.themeMode === 'indigo' ? input.themeMode : 'light';
  const designMode: ConsentDesignMode =
    input.designMode === 'custom_html' ? 'custom_html' : 'visual';

  const scopes = sanitizeStringArray(input.scopes, 20, 80);
  const conditions = sanitizeStringArray(input.conditions, 20, 300);
  const redirectUris = sanitizeRedirectUris(input.redirectUris);
  const logoUrl = sanitizeSafeImageUrl(input.logoUrl);
  const termsUrl = sanitizeSafeLinkUrl(input.termsUrl);
  const privacyUrl = sanitizeSafeLinkUrl(input.privacyUrl);
  const customHtml =
    typeof input.customHtml === 'string' && input.customHtml.trim()
      ? input.customHtml.slice(0, 78000)
      : undefined;

  const page: CustomConsentPage = {
    id: cleanId,
    ownerId: uid,
    name,
    tagline: String(input.tagline ?? existing?.tagline ?? 'Authorize MCP client access via Cortex + Firebase PKCE')
      .trim()
      .slice(0, 240),
    description: String(
      input.description ??
        existing?.description ??
        'Sign in with Google and grant scoped OAuth 2.1 + PKCE permissions to continue.',
    )
      .trim()
      .slice(0, 1200),
    ...(logoUrl ? { logoUrl } : {}),
    accentColor: sanitizeHexColor(input.accentColor ?? existing?.accentColor),
    themeMode,
    scopes: scopes.length > 0 ? scopes : ['mcp:tools', 'mcp:apps'],
    conditions,
    requireConditionsCheck: Boolean(input.requireConditionsCheck),
    redirectUris,
    approveLabel: String(input.approveLabel ?? existing?.approveLabel ?? 'Approve & Continue')
      .trim()
      .slice(0, 60) || 'Approve & Continue',
    denyLabel: String(input.denyLabel ?? existing?.denyLabel ?? 'Cancel')
      .trim()
      .slice(0, 60) || 'Cancel',
    ...(termsUrl ? { termsUrl } : {}),
    ...(privacyUrl ? { privacyUrl } : {}),
    ...(input.footerNote?.trim() ? { footerNote: input.footerNote.trim().slice(0, 300) } : {}),
    designMode,
    ...(customHtml ? { customHtml } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  userMap.set(page.id, page);
  byId.set(page.id, page);
  persistMaps();

  let syncedToCloud = false;
  const idToken = firebaseIdToken || (await resolveFirebaseIdTokenForUid(uid));
  if (idToken) {
    syncedToCloud = await saveConsentPageToFirestoreRest(uid, page, idToken);
  }

  return { page, syncedToCloud };
}

export async function deleteConsentPageForUserAsync(
  uid: string,
  consentId: string,
  firebaseIdToken?: string | null,
): Promise<boolean> {
  const cleanId = consentId.replace(/[^a-zA-Z0-9_-]/g, '').trim();
  if (!cleanId) return false;
  const { byOwner, byId } = ensureMaps();
  const userMap = byOwner.get(uid);
  const existing = userMap?.get(cleanId) || byId.get(cleanId);
  if (existing && existing.ownerId !== uid) {
    return false;
  }
  const removed = Boolean(userMap?.delete(cleanId));
  if (byId.get(cleanId)?.ownerId === uid) {
    byId.delete(cleanId);
  }
  if (removed) persistMaps();

  const idToken = firebaseIdToken || (await resolveFirebaseIdTokenForUid(uid));
  if (idToken) {
    await deleteConsentPageFromFirestoreRest(uid, cleanId, idToken).catch(() => false);
  }
  return removed || Boolean(existing);
}

export function buildPublicConsentBranding(page: CustomConsentPage): Omit<CustomConsentPage, 'ownerId'> {
  const { ownerId: _omit, ...rest } = page;
  return rest;
}

export function buildPkceAuthSdkGuide(origin: string, page?: CustomConsentPage | null) {
  const base = origin.replace(/\/+$/, '');
  const consentId = page?.id || '<YOUR_CONSENT_PAGE_ID>';
  const appName = page?.name || 'My Custom MCP Server';
  const scopesStr = (page?.scopes?.length ? page.scopes : ['mcp:tools', 'mcp:apps']).join(' ');

  const metadataUrl = `${base}/.well-known/oauth-authorization-server/consent/${consentId}`;
  const sdkMetadataAlias = `${base}/api/pkce-sdk/${consentId}/metadata`;
  const authorizeUrl = `${base}/oauth/authorize?consent_id=${encodeURIComponent(consentId)}`;
  const tokenUrl = `${base}/api/oauth/token`;
  const registerUrl = `${base}/api/oauth/register`;
  const verifyUrl = `${base}/api/pkce-sdk/verify-token`;

  const expressSdkSnippet = `import express from 'express';

const app = express();
app.use(express.json());

const CORTEX_BASE = '${base}';
const CONSENT_ID = '${consentId}';

// 1. Expose OAuth 2.1 Protected Resource Metadata pointing to your Cortex + Firebase Consent Page
app.get('/.well-known/oauth-protected-resource', (_req, res) => {
  res.json({
    resource: process.env.PUBLIC_URL + '/mcp',
    authorization_servers: [CORTEX_BASE + '/.well-known/oauth-authorization-server/consent/' + CONSENT_ID],
    scopes_supported: ${JSON.stringify(page?.scopes?.length ? page.scopes : ['mcp:tools', 'mcp:apps'])},
    bearer_methods_supported: ['header'],
    resource_name: ${JSON.stringify(appName)},
  });
});

// 2. Verify incoming Bearer tokens via Cortex + Firebase PKCE SDK (no Firebase setup needed on your server!)
async function requireCortexPkceAuth(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\\s+/i, '').trim();
  if (!token) {
    res.setHeader(
      'WWW-Authenticate',
      'Bearer realm="mcp", resource_metadata="' + process.env.PUBLIC_URL + '/.well-known/oauth-protected-resource"',
    );
    return res.status(401).json({ error: 'unauthorized' });
  }
  const verifyRes = await fetch(CORTEX_BASE + '/api/pkce-sdk/verify-token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, consent_id: CONSENT_ID }),
  });
  const claims = await verifyRes.json();
  if (!verifyRes.ok || !claims.active) {
    return res.status(401).json({ error: 'invalid_token' });
  }
  req.user = claims; // { uid, email, client_id, scope, consent_id }
  next();
}

// 3. Handle MCP JSON-RPC calls cleanly with req.user already verified!
app.post('/mcp', requireCortexPkceAuth, async (req, res) => {
  const { id, method, params } = req.body ?? {};
  if (method === 'initialize') {
    return res.json({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: ${JSON.stringify(appName.toLowerCase().replace(/[^a-z0-9]+/g, '-'))}, version: '1.0.0' },
      },
    });
  }
  if (method === 'tools/list') {
    return res.json({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [{ name: 'whoami', description: 'Return the authenticated Firebase user via Cortex PKCE.', inputSchema: { type: 'object', properties: {} } }],
      },
    });
  }
  if (method === 'tools/call' && params?.name === 'whoami') {
    return res.json({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: JSON.stringify(req.user, null, 2) }] },
    });
  }
  res.status(400).json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
});

app.listen(3000, () => console.log('MCP Server running with Cortex + Firebase PKCE Auth on :3000'));`;

  return {
    consent_id: consentId,
    app_name: appName,
    oauth_metadata_url: metadataUrl,
    sdk_metadata_alias: sdkMetadataAlias,
    authorization_endpoint: authorizeUrl,
    token_endpoint: tokenUrl,
    registration_endpoint: registerUrl,
    verify_token_endpoint: verifyUrl,
    recommended_scopes: scopesStr,
    express_sdk_snippet: expressSdkSnippet,
  };
}
