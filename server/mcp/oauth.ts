import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { verifyFirebaseIdToken, verifyMcpBearerToken } from './backend-mcp.ts';
import { getConsentPageByIdAsync } from './consent-pages.ts';
import {
  getCachedRefreshTokenForUid,
  rememberUserFirebaseTokens,
  sealFirebaseRefreshToken,
  unsealFirebaseRefreshToken,
} from './firestore-rest.ts';
import { getSharedSigningSecret } from './secret.ts';

interface GlobalOAuthState {
  usedCodes?: Set<string>;
  revokedTokens?: Set<string>;
}

const g = globalThis as unknown as { __cortexOAuthState?: GlobalOAuthState };
if (!g.__cortexOAuthState) {
  g.__cortexOAuthState = {};
}
const oauthState = g.__cortexOAuthState;

export function getOAuthSigningSecret(): Buffer {
  return getSharedSigningSecret();
}

function getUsedCodes(): Set<string> {
  if (!oauthState.usedCodes) oauthState.usedCodes = new Set();
  return oauthState.usedCodes;
}

function getRevokedOAuthTokens(): Set<string> {
  if (!oauthState.revokedTokens) oauthState.revokedTokens = new Set();
  return oauthState.revokedTokens;
}

function signPayload<T extends object>(prefix: string, payload: T): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigHex = createHmac('sha256', getOAuthSigningSecret())
    .update(`${prefix}:${payloadB64}`)
    .digest('hex');
  return `${prefix}${payloadB64}.${sigHex}`;
}

function verifySignedPayload<T>(prefix: string, token: string): T | null {
  const clean = token.trim();
  if (!clean.startsWith(prefix)) return null;
  const body = clean.slice(prefix.length);
  const dotIdx = body.lastIndexOf('.');
  if (dotIdx <= 0) return null;
  const payloadB64 = body.slice(0, dotIdx);
  const sigHex = body.slice(dotIdx + 1);
  if (!/^[a-f0-9]{64}$/i.test(sigHex)) return null;

  const expectedHex = createHmac('sha256', getOAuthSigningSecret())
    .update(`${prefix}:${payloadB64}`)
    .digest('hex');
  const a = Buffer.from(sigHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  try {
    return JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as T;
  } catch {
    return null;
  }
}

function deriveClientSecret(clientId: string): string {
  return `ctx_sec_${createHmac('sha256', getOAuthSigningSecret())
    .update(`client_secret:${clientId}`)
    .digest('base64url')}`;
}

export function getPublicOrigin(req: Request): string {
  const protoHeader = req.headers['x-forwarded-proto'] || req.headers['x-vercel-forwarded-proto'];
  const proto =
    (Array.isArray(protoHeader) ? protoHeader[0] : protoHeader)?.split(',')[0]?.trim() ||
    req.protocol ||
    'https';
  const hostHeader =
    req.headers['x-forwarded-host'] ||
    req.headers['x-vercel-forwarded-host'] ||
    req.headers.host ||
    'cortex-agent-harness.vercel.app';
  const host = (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader).split(',')[0].trim();
  return `${proto}://${host}`;
}

export function buildWwwAuthenticateHeader(req: Request): string {
  const origin = getPublicOrigin(req);
  return `Bearer realm="Cortex MCP", resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="mcp:tools mcp:apps mcp:terminal"`;
}

export interface RegisteredOAuthClient {
  id: string;
  clientName: string;
  redirectUris: string[];
  authMethod: 'none' | 'client_secret_post' | 'client_secret_basic';
  iat: number;
}

interface AuthCodePayload {
  jti: string;
  uid: string;
  email: string;
  clientId: string;
  clientName?: string;
  consentId?: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource?: string;
  fbRef?: string;
  exp: number;
}

export interface OAuthAccessTokenPayload {
  tokenId: string;
  uid: string;
  email: string;
  clientId: string;
  clientName?: string;
  consentId?: string;
  scope: string;
  resource?: string;
  fbRef?: string;
  exp: number;
  kind: 'access';
}

interface OAuthRefreshTokenPayload {
  tokenId: string;
  uid: string;
  email: string;
  clientId: string;
  clientName?: string;
  consentId?: string;
  scope: string;
  resource?: string;
  fbRef?: string;
  exp: number;
  kind: 'refresh';
}

const CLIENT_PREFIX = 'ctx_cli_';
const CODE_PREFIX = 'ctx_code_';
const ACCESS_PREFIX = 'ctx_oauth_';
const REFRESH_PREFIX = 'ctx_ref_';
const SUPPORTED_SCOPES = ['mcp:tools', 'mcp:apps', 'mcp:terminal'];

function isValidRedirectUri(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:') return true;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function verifyOAuthAccessToken(rawToken: string): OAuthAccessTokenPayload | null {
  const decoded = verifySignedPayload<OAuthAccessTokenPayload>(ACCESS_PREFIX, rawToken);
  if (!decoded || decoded.kind !== 'access' || !decoded.uid || !decoded.tokenId) return null;
  if (Date.now() > decoded.exp) return null;
  if (getRevokedOAuthTokens().has(decoded.tokenId)) return null;
  return decoded;
}

export function unsealOAuthFbRefreshToken(fbRef: string | undefined): string | undefined {
  return unsealFirebaseRefreshToken(fbRef, getOAuthSigningSecret());
}

// RFC 9728 Protected Resource Metadata
export function handleProtectedResourceMetadata(req: Request, res: Response): void {
  const origin = getPublicOrigin(req);
  res.json({
    resource: `${origin}/api/mcp`,
    authorization_servers: [origin],
    scopes_supported: SUPPORTED_SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'Cortex Agent Harness MCP',
    resource_documentation: origin,
  });
}

// RFC 8414 Authorization Server Metadata (and OpenID discovery alias)
export function handleAuthorizationServerMetadata(req: Request, res: Response): void {
  const origin = getPublicOrigin(req);
  res.json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    revocation_endpoint: `${origin}/api/oauth/revoke`,
    scopes_supported: SUPPORTED_SCOPES,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: false,
  });
}

// RFC 7591 Dynamic Client Registration (Stateless HMAC-signed client_id)
export function handleDynamicClientRegister(req: Request, res: Response): void {
  const body = (req.body ?? {}) as {
    client_name?: unknown;
    redirect_uris?: unknown;
    token_endpoint_auth_method?: unknown;
    grant_types?: unknown;
    response_types?: unknown;
    scope?: unknown;
  };

  if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0) {
    res.status(400).json({
      error: 'invalid_redirect_uri',
      error_description: 'redirect_uris must be a non-empty array of HTTPS or localhost URLs.',
    });
    return;
  }

  const redirectUris: string[] = [];
  for (const item of body.redirect_uris) {
    if (typeof item !== 'string' || !isValidRedirectUri(item)) {
      res.status(400).json({
        error: 'invalid_redirect_uri',
        error_description: `Invalid redirect_uri: ${String(item)}. HTTPS (or localhost HTTP) is required.`,
      });
      return;
    }
    redirectUris.push(item);
  }

  const rawAuthMethod = String(body.token_endpoint_auth_method ?? 'none');
  const authMethod: RegisteredOAuthClient['authMethod'] =
    rawAuthMethod === 'client_secret_post' || rawAuthMethod === 'client_secret_basic'
      ? rawAuthMethod
      : 'none';

  const clientName =
    typeof body.client_name === 'string' && body.client_name.trim()
      ? body.client_name.trim().slice(0, 80)
      : 'External MCP Client';

  const nowSec = Math.floor(Date.now() / 1000);
  const clientRecord: RegisteredOAuthClient = {
    id: randomUUID().replace(/-/g, '').slice(0, 12),
    clientName,
    redirectUris,
    authMethod,
    iat: nowSec,
  };

  const clientId = signPayload(CLIENT_PREFIX, clientRecord);
  const response: Record<string, unknown> = {
    client_id: clientId,
    client_id_issued_at: nowSec,
    client_name: clientName,
    redirect_uris: redirectUris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: authMethod,
    scope: SUPPORTED_SCOPES.join(' '),
  };

  if (authMethod !== 'none') {
    response.client_secret = deriveClientSecret(clientId);
    response.client_secret_expires_at = 0;
  }

  res.status(201).json(response);
}

// Validate authorization query parameters before rendering Consent UI
export async function handleValidateAuthorizeRequest(req: Request, res: Response): Promise<void> {
  const clientId = String(req.query.client_id ?? '');
  const redirectUri = String(req.query.redirect_uri ?? '');
  const responseType = String(req.query.response_type ?? '');
  const codeChallenge = String(req.query.code_challenge ?? '');
  const codeChallengeMethod = String(req.query.code_challenge_method ?? '');
  const consentId = String(req.query.consent_id ?? '').trim();
  const scope = String(req.query.scope ?? SUPPORTED_SCOPES.join(' ')).trim();

  const customPage = consentId ? await getConsentPageByIdAsync(consentId) : null;

  const client = verifySignedPayload<RegisteredOAuthClient>(CLIENT_PREFIX, clientId);
  if (!client) {
    res.status(400).json({
      error: 'invalid_client',
      error_description: 'Unregistered or invalid client_id. Dynamic Client Registration is required.',
    });
    return;
  }

  if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
    res.status(400).json({
      error: 'invalid_redirect_uri',
      error_description: 'The redirect_uri does not match the registered client redirect_uris.',
    });
    return;
  }

  if (customPage && customPage.redirectUris.length > 0 && !customPage.redirectUris.includes(redirectUri)) {
    res.status(400).json({
      error: 'invalid_redirect_uri',
      error_description: 'The redirect_uri is not on this custom consent page allowlist.',
    });
    return;
  }

  if (responseType !== 'code') {
    res.status(400).json({
      error: 'unsupported_response_type',
      error_description: 'Only response_type=code is supported.',
    });
    return;
  }

  if (!codeChallenge || codeChallenge.length < 43 || codeChallengeMethod !== 'S256') {
    res.status(400).json({
      error: 'invalid_request',
      error_description: 'PKCE with code_challenge and code_challenge_method=S256 is required.',
    });
    return;
  }

  let redirectHost = redirectUri;
  try {
    redirectHost = new URL(redirectUri).host;
  } catch {
    // Keep full string if parsing fails
  }

  res.json({
    valid: true,
    clientName: customPage?.name || client.clientName,
    redirectHost,
    consentId: customPage?.id || undefined,
    scopes: scope
      ? scope.split(/\s+/).filter(Boolean)
      : customPage?.scopes?.length
        ? customPage.scopes
        : SUPPORTED_SCOPES,
  });
}

// Authenticated user approves OAuth request -> returns redirect URL with authorization code + iss
export async function handleApproveAuthorizeRequest(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as {
    idToken?: string;
    fbRefreshToken?: string;
    client_id?: string;
    consent_id?: string;
    redirect_uri?: string;
    response_type?: string;
    code_challenge?: string;
    code_challenge_method?: string;
    state?: string;
    scope?: string;
    resource?: string;
  };

  const idToken = String(body.idToken ?? '');
  const user = await verifyFirebaseIdToken(idToken);
  if (!user) {
    res.status(401).json({
      error: 'access_denied',
      error_description: 'Please sign in with Google before authorizing this client.',
    });
    return;
  }

  const explicitFbRef = typeof body.fbRefreshToken === 'string' ? body.fbRefreshToken.trim() : '';
  const fbRefreshToken = explicitFbRef || getCachedRefreshTokenForUid(user.uid) || '';
  rememberUserFirebaseTokens(user.uid, { idToken, refreshToken: explicitFbRef || fbRefreshToken || undefined });
  const sealedFbRef = fbRefreshToken
    ? sealFirebaseRefreshToken(fbRefreshToken, getOAuthSigningSecret())
    : undefined;

  const clientId = String(body.client_id ?? '');
  const consentId = String(body.consent_id ?? '').trim() || undefined;
  const redirectUri = String(body.redirect_uri ?? '');
  const codeChallenge = String(body.code_challenge ?? '');
  const codeChallengeMethod = String(body.code_challenge_method ?? '');

  const client = verifySignedPayload<RegisteredOAuthClient>(CLIENT_PREFIX, clientId);
  if (!client || !client.redirectUris.includes(redirectUri)) {
    res.status(400).json({
      error: 'invalid_client',
      error_description: 'Client or redirect_uri validation failed.',
    });
    return;
  }

  if (consentId) {
    const customPage = await getConsentPageByIdAsync(consentId);
    if (customPage && customPage.redirectUris.length > 0 && !customPage.redirectUris.includes(redirectUri)) {
      res.status(400).json({
        error: 'invalid_redirect_uri',
        error_description: 'The redirect_uri is not allowed for this consent page.',
      });
      return;
    }
  }

  if (!codeChallenge || codeChallenge.length < 43 || codeChallengeMethod !== 'S256') {
    res.status(400).json({
      error: 'invalid_request',
      error_description: 'PKCE code_challenge_method=S256 is required.',
    });
    return;
  }

  const scope = String(body.scope ?? SUPPORTED_SCOPES.join(' ')).trim() || SUPPORTED_SCOPES.join(' ');
  const code = signPayload<AuthCodePayload>(CODE_PREFIX, {
    jti: randomUUID(),
    uid: user.uid,
    email: user.email,
    clientId,
    clientName: client.clientName,
    ...(consentId ? { consentId } : {}),
    redirectUri,
    codeChallenge,
    scope,
    resource: body.resource ? String(body.resource) : undefined,
    ...(sealedFbRef ? { fbRef: sealedFbRef } : {}),
    exp: Date.now() + 5 * 60 * 1000,
  });

  const target = new URL(redirectUri);
  target.searchParams.set('code', code);
  if (body.state) target.searchParams.set('state', String(body.state));
  target.searchParams.set('iss', getPublicOrigin(req));

  res.json({ redirectTo: target.toString() });
}

function extractClientCredentials(req: Request): { clientId: string; clientSecret: string } {
  const body = (req.body ?? {}) as Record<string, unknown>;
  let clientId = typeof body.client_id === 'string' ? body.client_id : '';
  let clientSecret = typeof body.client_secret === 'string' ? body.client_secret : '';

  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('basic ')) {
    try {
      const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      if (idx >= 0) {
        clientId = decodeURIComponent(decoded.slice(0, idx));
        clientSecret = decodeURIComponent(decoded.slice(idx + 1));
      }
    } catch {
      // Ignore malformed Basic auth header
    }
  }

  return { clientId, clientSecret };
}

function verifyClientAuth(
  client: RegisteredOAuthClient,
  clientId: string,
  clientSecret: string,
): boolean {
  if (client.authMethod === 'none') return true;
  if (!clientSecret) return false;
  const expected = deriveClientSecret(clientId);
  const a = Buffer.from(clientSecret, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

// OAuth 2.1 Token Endpoint (authorization_code + PKCE S256, and refresh_token)
export function handleOAuthToken(req: Request, res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');

  const body = (req.body ?? {}) as Record<string, unknown>;
  const grantType = String(body.grant_type ?? '');
  const { clientId: headerOrBodyClientId, clientSecret } = extractClientCredentials(req);

  if (grantType === 'authorization_code') {
    const code = String(body.code ?? '');
    const redirectUri = String(body.redirect_uri ?? '');
    const codeVerifier = String(body.code_verifier ?? '');

    const payload = verifySignedPayload<AuthCodePayload>(CODE_PREFIX, code);
    if (!payload || Date.now() > payload.exp) {
      res.status(400).json({
        error: 'invalid_grant',
        error_description: 'Authorization code is invalid or expired.',
      });
      return;
    }

    if (getUsedCodes().has(payload.jti)) {
      res.status(400).json({
        error: 'invalid_grant',
        error_description: 'Authorization code has already been redeemed.',
      });
      return;
    }

    const effectiveClientId = headerOrBodyClientId || payload.clientId;
    const client = verifySignedPayload<RegisteredOAuthClient>(CLIENT_PREFIX, effectiveClientId);
    if (!client || effectiveClientId !== payload.clientId) {
      res.status(401).json({
        error: 'invalid_client',
        error_description: 'Client identifier mismatch.',
      });
      return;
    }

    if (!verifyClientAuth(client, effectiveClientId, clientSecret)) {
      res.status(401).json({
        error: 'invalid_client',
        error_description: 'Invalid client credentials.',
      });
      return;
    }

    if (redirectUri !== payload.redirectUri) {
      res.status(400).json({
        error: 'invalid_grant',
        error_description: 'redirect_uri mismatch.',
      });
      return;
    }

    if (!codeVerifier) {
      res.status(400).json({
        error: 'invalid_request',
        error_description: 'PKCE code_verifier is required.',
      });
      return;
    }

    const computedChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
    const a = Buffer.from(computedChallenge, 'utf8');
    const b = Buffer.from(payload.codeChallenge, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      res.status(400).json({
        error: 'invalid_grant',
        error_description: 'PKCE code_verifier verification failed.',
      });
      return;
    }

    getUsedCodes().add(payload.jti);

    const tokenId = randomUUID();
    const accessToken = signPayload<OAuthAccessTokenPayload>(ACCESS_PREFIX, {
      tokenId,
      uid: payload.uid,
      email: payload.email,
      clientId: payload.clientId,
      clientName: payload.clientName || client.clientName,
      ...(payload.consentId ? { consentId: payload.consentId } : {}),
      scope: payload.scope,
      resource: payload.resource,
      ...(payload.fbRef ? { fbRef: payload.fbRef } : {}),
      exp: Date.now() + 3600 * 1000,
      kind: 'access',
    });

    const refreshToken = signPayload<OAuthRefreshTokenPayload>(REFRESH_PREFIX, {
      tokenId,
      uid: payload.uid,
      email: payload.email,
      clientId: payload.clientId,
      clientName: payload.clientName || client.clientName,
      ...(payload.consentId ? { consentId: payload.consentId } : {}),
      scope: payload.scope,
      resource: payload.resource,
      ...(payload.fbRef ? { fbRef: payload.fbRef } : {}),
      exp: Date.now() + 30 * 24 * 3600 * 1000,
      kind: 'refresh',
    });

    res.json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: refreshToken,
      scope: payload.scope,
    });
    return;
  }

  if (grantType === 'refresh_token') {
    const rawRefresh = String(body.refresh_token ?? '');
    const payload = verifySignedPayload<OAuthRefreshTokenPayload>(REFRESH_PREFIX, rawRefresh);
    if (
      !payload ||
      payload.kind !== 'refresh' ||
      Date.now() > payload.exp ||
      getRevokedOAuthTokens().has(payload.tokenId)
    ) {
      res.status(400).json({
        error: 'invalid_grant',
        error_description: 'Refresh token is invalid, expired, or revoked.',
      });
      return;
    }

    const effectiveClientId = headerOrBodyClientId || payload.clientId;
    const client = verifySignedPayload<RegisteredOAuthClient>(CLIENT_PREFIX, effectiveClientId);
    if (!client || effectiveClientId !== payload.clientId) {
      res.status(401).json({
        error: 'invalid_client',
        error_description: 'Client identifier mismatch.',
      });
      return;
    }

    if (!verifyClientAuth(client, effectiveClientId, clientSecret)) {
      res.status(401).json({
        error: 'invalid_client',
        error_description: 'Invalid client credentials.',
      });
      return;
    }

    const newTokenId = randomUUID();
    const accessToken = signPayload<OAuthAccessTokenPayload>(ACCESS_PREFIX, {
      tokenId: newTokenId,
      uid: payload.uid,
      email: payload.email,
      clientId: payload.clientId,
      clientName: payload.clientName || client.clientName,
      ...(payload.consentId ? { consentId: payload.consentId } : {}),
      scope: payload.scope,
      resource: payload.resource,
      ...(payload.fbRef ? { fbRef: payload.fbRef } : {}),
      exp: Date.now() + 3600 * 1000,
      kind: 'access',
    });

    const nextRefreshToken = signPayload<OAuthRefreshTokenPayload>(REFRESH_PREFIX, {
      tokenId: newTokenId,
      uid: payload.uid,
      email: payload.email,
      clientId: payload.clientId,
      clientName: payload.clientName || client.clientName,
      ...(payload.consentId ? { consentId: payload.consentId } : {}),
      scope: payload.scope,
      resource: payload.resource,
      ...(payload.fbRef ? { fbRef: payload.fbRef } : {}),
      exp: Date.now() + 30 * 24 * 3600 * 1000,
      kind: 'refresh',
    });

    res.json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: nextRefreshToken,
      scope: payload.scope,
    });
    return;
  }

  res.status(400).json({
    error: 'unsupported_grant_type',
    error_description: 'Supported grant_types are authorization_code and refresh_token.',
  });
}

export function handleOAuthRevoke(req: Request, res: Response): void {
  const token = String((req.body as { token?: unknown })?.token ?? '');
  const access = verifySignedPayload<OAuthAccessTokenPayload>(ACCESS_PREFIX, token);
  if (access?.tokenId) getRevokedOAuthTokens().add(access.tokenId);
  const refresh = verifySignedPayload<OAuthRefreshTokenPayload>(REFRESH_PREFIX, token);
  if (refresh?.tokenId) getRevokedOAuthTokens().add(refresh.tokenId);
  res.status(200).json({ ok: true });
}

export async function handleConsentDiscoveryMetadata(req: Request, res: Response): Promise<void> {
  const origin = getPublicOrigin(req);
  const consentId = String(req.params.consentId ?? '').trim();
  const page = consentId ? await getConsentPageByIdAsync(consentId) : null;
  if (!page) {
    res.status(404).json({ error: 'not_found', error_description: 'Consent page not found.' });
    return;
  }
  res.json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize?consent_id=${encodeURIComponent(page.id)}`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    revocation_endpoint: `${origin}/api/oauth/revoke`,
    introspection_endpoint: `${origin}/api/pkce-sdk/verify-token`,
    scopes_supported: page.scopes.length > 0 ? page.scopes : SUPPORTED_SCOPES,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    consent_page_id: page.id,
    service_name: page.name,
  });
}

export function handleVerifyPkceSdkToken(req: Request, res: Response): void {
  const body = (req.body ?? {}) as { token?: string; consent_id?: string };
  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const rawToken = String(body.token || (bearerMatch ? bearerMatch[1] : '') || '').trim();
  if (!rawToken) {
    res.status(400).json({ active: false, error: 'missing_token' });
    return;
  }

  const oauthPayload = verifyOAuthAccessToken(rawToken);
  if (oauthPayload) {
    if (body.consent_id && oauthPayload.consentId && oauthPayload.consentId !== body.consent_id) {
      res.status(403).json({
        active: false,
        error: 'consent_id_mismatch',
        error_description: 'Token was not minted for the requested consent page.',
      });
      return;
    }
    res.json({
      active: true,
      token_type: 'oauth_pkce',
      uid: oauthPayload.uid,
      email: oauthPayload.email,
      client_id: oauthPayload.clientId,
      client_name: oauthPayload.clientName,
      consent_id: oauthPayload.consentId,
      scope: oauthPayload.scope,
      exp: Math.floor(oauthPayload.exp / 1000),
    });
    return;
  }

  const mcpPayload = verifyMcpBearerToken(rawToken);
  if (mcpPayload) {
    res.json({
      active: true,
      token_type: 'mcp_bearer',
      uid: mcpPayload.uid,
      email: mcpPayload.email,
      client_name: mcpPayload.clientName,
      scope: SUPPORTED_SCOPES.join(' '),
      iat: Math.floor(mcpPayload.iat / 1000),
    });
    return;
  }

  res.status(401).json({ active: false, error: 'invalid_or_expired_token' });
}
