import { randomUUID } from 'node:crypto';
import express from 'express';
import type { Request, Response } from 'express';
import type {
  AccountApp,
  AgentPresetId,
  CustomConsentPageInput,
  CustomMcpServerInput,
  CustomPluginSpec,
  MemoryEntry,
  PermissionPreset,
  SessionState,
  StreamEvent,
  WorkspaceCheckpoint,
  WorkspaceFile,
} from '../shared/types.ts';
import { abortSessionRun, resolveApproval, runAgentTurn } from './harness/agent-loop.ts';
import { executeMcpServerTool, resolveAllMcpServers } from './harness/mcp-hub.ts';
import {
  completeCustomMcpPkceCallback,
  deleteCustomMcpServerAsync,
  discoverCustomMcpTools,
  listCustomMcpServersAsync,
  saveCustomMcpServerAsync,
  startCustomMcpPkceAuthorization,
  toggleCustomMcpServerAsync,
} from './harness/custom-mcp.ts';
import { composeHarnessContext, detectLanguage, verifyAllHarnessTools } from './harness/plugins.ts';
import { PRESETS } from './harness/presets.ts';
import { bundleWorkspacePreview } from './harness/preview-bundler.ts';
import {
  createSessionRecord,
  deleteGlobalMemoryEntry,
  deleteSession,
  getGlobalMemory,
  getSession,
  hydrateGlobalMemory,
  listSessions,
  setGlobalMemoryEntry,
  upsertSession,
} from './harness/session-store.ts';
import { runTerminalCommand } from './harness/terminal.ts';
import {
  deleteAccountAppForUserAsync,
  extractBearerToken,
  getAccountAppForUserAsync,
  handleBackendMcpInfo,
  handleBackendMcpJsonRpc,
  listAccountAppsForUserAsync,
  listMcpActivitiesForUserAsync,
  mintMcpBearerToken,
  mintPreviewSessionCookie,
  recordMcpActivityForUser,
  revokeMcpTokenId,
  syncAccountAppsFromClient,
  verifyFirebaseIdToken,
  verifyPreviewSessionCookie,
  verifyPreviewToken,
  type VerifiedAccountUser,
} from './mcp/backend-mcp.ts';
import {
  buildPkceAuthSdkGuide,
  buildPublicConsentBranding,
  deleteConsentPageForUserAsync,
  getConsentPageByIdAsync,
  listConsentPagesForUserAsync,
  saveConsentPageForUserAsync,
} from './mcp/consent-pages.ts';
import { rememberUserFirebaseTokens, resolveFirebaseIdTokenForUid } from './mcp/firestore-rest.ts';
import { isPersistentSigningSecretConfigured } from './mcp/secret.ts';
import {
  getPublicOrigin,
  handleApproveAuthorizeRequest,
  handleAuthorizationServerMetadata,
  handleConsentDiscoveryMetadata,
  handleDynamicClientRegister,
  handleOAuthRevoke,
  handleOAuthToken,
  handleProtectedResourceMetadata,
  handleValidateAuthorizeRequest,
  handleVerifyPkceSdkToken,
} from './mcp/oauth.ts';
import {
  connectVercelWithTokenAsync,
  createProviderAuthorizationUrl,
  deployAppToVercelReal,
  disconnectProviderAsync,
  getConnectedProviderTokenAsync,
  getConnectedVercelCredentialsAsync,
  getProviderConnectionsStatusAsync,
  handleProviderOAuthCallback,
  isAllowedRequestOrigin,
  pushAppToGithubReal,
  recoverOrValidateProviderToken,
  syncProviderCookiesToCloud,
} from './mcp/provider-oauth.ts';
import {
  readAiVaultAsync,
  persistAiVaultAsync,
  buildPublicAiProvidersStatus,
  testAiProviderConnection,
  PROVIDER_DEFAULTS,
} from './harness/ai-providers.ts';
import {
  runPlaywrightAutomation,
  resolvePlaywrightChromium,
} from './mcp/core/autonomous-engineering.ts';
import type {
  AdminStorageConfig,
  AdminUserBundle,
  AiProviderId,
  DeviceBackendMutation,
  DeviceRelayCommand,
} from '../shared/types.ts';
import {
  ackPendingDeviceMutations,
  checkUserWriteAllowed,
  deleteManagedUserData,
  deleteUserSessionAsync,
  getLiveDeviceStatus,
  getPublicAdminStorageConfig,
  getSingleUserBundleForAdmin,
  hydrateAdminStorageFromCloud,
  isAuthorizedAdminUser,
  isLiveDeviceConnected,
  isValidBridgeToken,
  listAllManagedUsersExport,
  listUserSessionsAsync,
  notifyDeviceMutation,
  recordManagedUserLogin,
  registerLiveDeviceConnection,
  resolveDeviceRelayReply,
  restoreUserBundleFromAdminDevice,
  syncAdminStorageToCloud,
  syncUserSessionsAsync,
  updateAdminStorageConfig,
  updateManagedUserAdminFields,
} from './harness/admin-storage.ts';

function ensureHydratedSession(
  id: string,
  snapshot?: SessionState,
  globalMemorySnapshot?: Record<string, MemoryEntry>,
): SessionState {
  hydrateGlobalMemory(globalMemorySnapshot);
  const existing = getSession(id);
  if (existing) {
    existing.checkpoints = existing.checkpoints ?? [];
    if (snapshot) {
      existing.presetId = snapshot.presetId ?? existing.presetId;
      existing.permissionPreset = snapshot.permissionPreset ?? existing.permissionPreset;
      existing.disabledTools = snapshot.disabledTools ?? existing.disabledTools;
      existing.connectedMcpServers = snapshot.connectedMcpServers ?? existing.connectedMcpServers;
      if (Array.isArray(snapshot.checkpoints) && existing.checkpoints.length === 0) {
        existing.checkpoints = snapshot.checkpoints;
      }
    }
    return existing;
  }
  if (snapshot && snapshot.id === id) {
    return upsertSession({ ...snapshot, checkpoints: snapshot.checkpoints ?? [] });
  }
  return createSessionRecord({ id });
}

function refreshSessionPlugins(session: SessionState): SessionState {
  const { ctx } = composeHarnessContext(session, {
    onWorkspaceChange: () => {},
    onTodosChange: () => {},
    onPlanChange: () => {},
    onMemoryChange: () => {},
    onCordisChange: () => {},
  });
  session.plugins = ctx.inspect();
  ctx.dispose();
  return upsertSession(session);
}

async function resolveOptionalAccountUser(req: Request): Promise<VerifiedAccountUser | null> {
  const bearer = extractBearerToken(req);
  if (
    !bearer ||
    bearer.startsWith('ctx_mcp_') ||
    bearer.startsWith('ctx_oauth_') ||
    bearer.startsWith('ctx_cli_')
  ) {
    return null;
  }
  return verifyFirebaseIdToken(bearer);
}

function extractFirebaseRefreshHeader(req: Request): string | undefined {
  const val = req.headers['x-firebase-refresh-token'];
  const raw = Array.isArray(val) ? val[0] : val;
  return typeof raw === 'string' && raw.trim().length > 10 ? raw.trim() : undefined;
}

async function resolveAdminUser(req: Request, res: Response): Promise<VerifiedAccountUser | null> {
  const user = await resolveOptionalAccountUser(req);
  if (!user) {
    res.status(401).json({ error: 'Authentication required for admin storage console.' });
    return null;
  }
  if (!isAuthorizedAdminUser(user)) {
    res.status(403).json({ error: 'Access denied. Only the authorized administrator account may access this storage console.' });
    return null;
  }
  return user;
}

function applyMcpPublicCors(req: Request, res: Response, next: express.NextFunction): void {
  const origin = req.headers.origin || '*';
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, X-Provider-Client-Id',
  );
  res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
}

function parseCookieValue(req: Request, cookieName: string): string {
  const raw = req.headers.cookie;
  if (!raw || typeof raw !== 'string') return '';
  for (const segment of raw.split(';')) {
    const eqIdx = segment.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = segment.slice(0, eqIdx).trim();
    if (key === cookieName) {
      const val = segment.slice(eqIdx + 1).trim();
      try {
        return decodeURIComponent(val);
      } catch {
        return val;
      }
    }
  }
  return '';
}

function setPreviewSessionCookie(req: Request, res: Response, uid: string, fbRefreshToken?: string): void {
  const cookieToken = mintPreviewSessionCookie(uid, fbRefreshToken);
  const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const parts = [
    `cortex_preview_session=${encodeURIComponent(cookieToken)}`,
    'Path=/api',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${7 * 24 * 60 * 60}`,
    ...(isSecure ? ['Secure'] : []),
  ];
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function createApiApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '6mb' }));
  app.use(express.urlencoded({ extended: false }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      runtime: 'cortex-harness-web',
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
      vercel: Boolean(process.env.VERCEL),
    });
  });

  // AI Provider Vault & Custom API Keys
  app.get('/api/ai/vault', async (req: Request, res: Response) => {
    try {
      const user = await resolveOptionalAccountUser(req);
      const fbIdToken = extractBearerToken(req);
      const vault = await readAiVaultAsync({ req, uid: user?.uid, fbIdToken });
      const status = buildPublicAiProvidersStatus(vault);
      res.json({ ok: true, ...status });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Failed to read AI vault' });
    }
  });

  app.post('/api/ai/vault', async (req: Request, res: Response) => {
    try {
      const user = await resolveOptionalAccountUser(req);
      const fbIdToken = extractBearerToken(req);
      const body = req.body as {
        activeProvider?: AiProviderId;
        entries?: Record<AiProviderId, { apiKey?: string; model?: string; baseUrl?: string; label?: string }>;
      };
      const vault = await readAiVaultAsync({ req, uid: user?.uid, fbIdToken });
      if (body.activeProvider) vault.activeProvider = body.activeProvider;
      if (body.entries) {
        for (const [k, v] of Object.entries(body.entries)) {
          const providerId = k as AiProviderId;
          const existing = vault.entries[providerId] || { provider: providerId, apiKey: '', model: '' };
          vault.entries[providerId] = {
            ...existing,
            ...(v.apiKey !== undefined ? { apiKey: v.apiKey } : {}),
            ...(v.model !== undefined ? { model: v.model } : {}),
            ...(v.baseUrl !== undefined ? { baseUrl: v.baseUrl } : {}),
            ...(v.label !== undefined ? { label: v.label } : {}),
          };
        }
      }
      await persistAiVaultAsync(vault, { req, res, uid: user?.uid, fbIdToken });
      const status = buildPublicAiProvidersStatus(vault);
      res.json({ ok: true, ...status });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Failed to update AI vault' });
    }
  });

  app.post('/api/ai/vault/test', async (req: Request, res: Response) => {
    try {
      const body = req.body as { provider: AiProviderId; apiKey: string; model: string; baseUrl?: string };
      if (!body.provider || !body.apiKey) {
        return res.status(400).json({ ok: false, error: 'Provider and API key are required.' });
      }
      const testRes = await testAiProviderConnection(body);
      res.json(testRes);
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'AI connection test failed' });
    }
  });

  // Remote Browser Service Endpoints (Accessible by external Vercel deployments)
  app.get('/api/browser/health', applyMcpPublicCors, (_req: Request, res: Response) => {
    const pw = resolvePlaywrightChromium();
    res.json({
      ok: pw.available,
      mode: pw.mode,
      executablePath: pw.executablePath,
      runtime: 'Google AI Studio Container',
    });
  });

  app.post('/api/browser/run', applyMcpPublicCors, async (req: Request, res: Response) => {
    try {
      const body = req.body as {
        url?: string;
        action?: 'navigate' | 'inspect' | 'screenshot' | 'responsive' | 'interact' | 'console' | 'network' | 'user_journey';
        selector?: string;
        textInput?: string;
        journey?: any[];
        viewports?: any[];
      };
      if (!body.url) {
        return res.status(400).json({ ok: false, error: 'url is required' });
      }
      const result = await runPlaywrightAutomation({
        url: body.url,
        action: body.action,
        selector: body.selector,
        textInput: body.textInput,
        journey: body.journey,
        viewports: body.viewports,
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Playwright execution failed',
      });
    }
  });

  // OAuth 2.1 Discovery & Endpoints (RFC 9728, RFC 8414, RFC 7591 + PKCE S256)
  app.use(
    [
      '/.well-known/*',
      '/api/mcp',
      '/api/oauth/*',
      '/api/pkce-sdk/*',
      '/api/browser/*',
      '/oauth/register',
      '/oauth/token',
      '/oauth/revoke',
    ],
    applyMcpPublicCors,
  );
  app.get('/.well-known/oauth-protected-resource', handleProtectedResourceMetadata);
  app.get('/.well-known/oauth-protected-resource/api/mcp', handleProtectedResourceMetadata);
  app.get('/.well-known/oauth-authorization-server', handleAuthorizationServerMetadata);
  app.get('/.well-known/oauth-authorization-server/api/mcp', handleAuthorizationServerMetadata);
  app.get('/.well-known/oauth-authorization-server/consent/:consentId', (req: Request, res: Response) => {
    void handleConsentDiscoveryMetadata(req, res);
  });
  app.get('/.well-known/openid-configuration', handleAuthorizationServerMetadata);
  app.post('/api/oauth/register', handleDynamicClientRegister);
  app.post('/oauth/register', handleDynamicClientRegister);
  app.get('/api/oauth/validate', (req: Request, res: Response) => {
    void handleValidateAuthorizeRequest(req, res);
  });
  app.post('/api/oauth/approve', (req: Request, res: Response) => {
    void handleApproveAuthorizeRequest(req, res);
  });
  app.post('/api/oauth/token', handleOAuthToken);
  app.post('/oauth/token', handleOAuthToken);
  app.post('/api/oauth/revoke', handleOAuthRevoke);
  app.post('/oauth/revoke', handleOAuthRevoke);

  // Hosted PKCE Auth SDK & Custom Consent Page Endpoints
  app.get('/api/pkce-sdk/:consentId/metadata', (req: Request, res: Response) => {
    void handleConsentDiscoveryMetadata(req, res);
  });
  app.post('/api/pkce-sdk/verify-token', handleVerifyPkceSdkToken);
  app.get('/api/oauth/consent-pages/public/:consentId', async (req: Request, res: Response) => {
    const page = await getConsentPageByIdAsync(req.params.consentId);
    if (!page) {
      res.status(404).json({ error: 'Consent page not found.' });
      return;
    }
    res.json({ consentPage: buildPublicConsentBranding(page) });
  });

  app.get('/api/consent-pages', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    const idToken = extractBearerToken(req);
    const pages = await listConsentPagesForUserAsync(user.uid, idToken);
    res.json({
      pages,
      signingSecretConfigured: isPersistentSigningSecretConfigured(),
    });
  });

  app.post('/api/consent-pages', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    try {
      const idToken = extractBearerToken(req);
      const body = (req.body ?? {}) as CustomConsentPageInput;
      if (body.id) {
        const existing = await getConsentPageByIdAsync(body.id, { uid: user.uid, firebaseIdToken: idToken });
        if (existing && existing.ownerId !== user.uid) {
          res.status(403).json({ error: 'Access denied.' });
          return;
        }
      }
      const { page, syncedToCloud } = await saveConsentPageForUserAsync(user.uid, body, idToken);
      res.status(201).json({
        ok: true,
        page,
        syncedToCloud,
        sdkGuide: buildPkceAuthSdkGuide(getPublicOrigin(req), page),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to save consent page.' });
    }
  });

  app.put('/api/consent-pages/:id', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    try {
      const idToken = extractBearerToken(req);
      const existing = await getConsentPageByIdAsync(req.params.id, { uid: user.uid, firebaseIdToken: idToken });
      if (existing && existing.ownerId !== user.uid) {
        res.status(403).json({ error: 'Access denied.' });
        return;
      }
      const body = (req.body ?? {}) as CustomConsentPageInput;
      const { page, syncedToCloud } = await saveConsentPageForUserAsync(
        user.uid,
        { ...body, id: req.params.id },
        idToken,
      );
      res.json({
        ok: true,
        page,
        syncedToCloud,
        sdkGuide: buildPkceAuthSdkGuide(getPublicOrigin(req), page),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to update consent page.' });
    }
  });

  app.delete('/api/consent-pages/:id', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    const idToken = extractBearerToken(req);
    const existing = await getConsentPageByIdAsync(req.params.id, { uid: user.uid, firebaseIdToken: idToken });
    if (existing && existing.ownerId !== user.uid) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    const ok = await deleteConsentPageForUserAsync(user.uid, req.params.id, idToken);
    res.json({ ok });
  });

  app.get('/api/consent-pages/:id/sdk-guide', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    const idToken = extractBearerToken(req);
    const page = await getConsentPageByIdAsync(req.params.id, { uid: user.uid, firebaseIdToken: idToken });
    if (!page || page.ownerId !== user.uid) {
      res.status(404).json({ error: 'Consent page not found.' });
      return;
    }
    res.json({ sdkGuide: buildPkceAuthSdkGuide(getPublicOrigin(req), page) });
  });

  // Third-Party OAuth 2.0 + PKCE Provider Flows (GitHub & Vercel Popup Authorization)
  app.get('/api/oauth/providers/status', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    const idToken = extractBearerToken(req);
    const fbRefreshToken = extractFirebaseRefreshHeader(req);
    if (user && (idToken || fbRefreshToken)) {
      rememberUserFirebaseTokens(user.uid, {
        ...(idToken ? { idToken } : {}),
        ...(fbRefreshToken ? { refreshToken: fbRefreshToken } : {}),
      });
    }
    const verify = req.query.verify === '1' || req.query.verify === 'true';
    const status = await getProviderConnectionsStatusAsync(req, {
      uid: user?.uid,
      fbIdToken: user ? idToken : null,
      fbRefreshToken: user ? fbRefreshToken : null,
      verify,
      res,
    });
    res.json(status);
  });

  app.post('/api/oauth/providers/sync-cloud', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    const idToken = extractBearerToken(req);
    const fbRefreshToken = extractFirebaseRefreshHeader(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required for cloud sync.' });
      return;
    }
    rememberUserFirebaseTokens(user.uid, {
      ...(idToken ? { idToken } : {}),
      ...(fbRefreshToken ? { refreshToken: fbRefreshToken } : {}),
    });
    const backfilled = await syncProviderCookiesToCloud(req, user.uid, idToken || undefined);
    const status = await getProviderConnectionsStatusAsync(req, {
      uid: user.uid,
      fbIdToken: idToken,
      fbRefreshToken,
      verify: true,
      res,
    });
    res.json({ ok: true, backfilled, ...status });
  });

  app.get('/api/oauth/providers/:provider/url', async (req: Request, res: Response) => {
    const rawProvider = req.params.provider;
    if (rawProvider !== 'github' && rawProvider !== 'vercel') {
      res.status(400).json({ error: 'Unsupported OAuth provider. Use github or vercel.' });
      return;
    }
    const user = await resolveOptionalAccountUser(req);
    const idToken = extractBearerToken(req);
    const fbRefreshToken = extractFirebaseRefreshHeader(req);
    if (user && (idToken || fbRefreshToken)) {
      rememberUserFirebaseTokens(user.uid, {
        ...(idToken ? { idToken } : {}),
        ...(fbRefreshToken ? { refreshToken: fbRefreshToken } : {}),
      });
    }
    const result = createProviderAuthorizationUrl(
      rawProvider,
      req,
      res,
      user?.uid,
      user ? { idToken: idToken || undefined, refreshToken: fbRefreshToken } : undefined,
    );
    if ('error' in result) {
      res.status(400).json(result);
      return;
    }
    res.json({ provider: rawProvider, ...result });
  });

  app.get(['/auth/github/callback', '/auth/github/callback/'], (req: Request, res: Response) => {
    void handleProviderOAuthCallback('github', req, res);
  });

  app.get(['/auth/vercel/callback', '/auth/vercel/callback/'], (req: Request, res: Response) => {
    void handleProviderOAuthCallback('vercel', req, res);
  });

  app.post('/api/oauth/providers/vercel/token', async (req: Request, res: Response) => {
    if (req.headers.origin) {
      if (!isAllowedRequestOrigin(req)) {
        res.status(403).json({ error: 'Forbidden origin' });
        return;
      }
    } else if (!req.headers['x-provider-client-id'] && !req.headers.authorization) {
      res.status(403).json({ error: 'Forbidden request' });
      return;
    }
    const body = (req.body ?? {}) as { token?: string; fbRefreshToken?: string };
    const rawToken = typeof body.token === 'string' ? body.token : '';
    const user = await resolveOptionalAccountUser(req);
    const idToken = extractBearerToken(req);
    const fbRefreshToken =
      (typeof body.fbRefreshToken === 'string' && body.fbRefreshToken.trim()) ||
      extractFirebaseRefreshHeader(req);
    if (user && (idToken || fbRefreshToken)) {
      rememberUserFirebaseTokens(user.uid, {
        ...(idToken ? { idToken } : {}),
        ...(fbRefreshToken ? { refreshToken: fbRefreshToken } : {}),
      });
    }
    try {
      const status = await connectVercelWithTokenAsync(req, res, rawToken, {
        uid: user?.uid,
        fbIdToken: user ? idToken : null,
      });
      res.json(status);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to connect Vercel token';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/oauth/providers/:provider/disconnect', async (req: Request, res: Response) => {
    if (!isAllowedRequestOrigin(req)) {
      res.status(403).json({ error: 'Forbidden origin' });
      return;
    }
    const rawProvider = req.params.provider;
    if (rawProvider !== 'github' && rawProvider !== 'vercel') {
      res.status(400).json({ error: 'Unsupported OAuth provider.' });
      return;
    }
    const user = await resolveOptionalAccountUser(req);
    const idToken = extractBearerToken(req);
    const fbRefreshToken = extractFirebaseRefreshHeader(req);
    if (user && (idToken || fbRefreshToken)) {
      rememberUserFirebaseTokens(user.uid, {
        ...(idToken ? { idToken } : {}),
        ...(fbRefreshToken ? { refreshToken: fbRefreshToken } : {}),
      });
    }
    await disconnectProviderAsync(rawProvider, req, res, {
      uid: user?.uid,
      fbIdToken: user ? idToken : null,
    });
    const status = await getProviderConnectionsStatusAsync(req, {
      uid: user?.uid,
      fbIdToken: user ? idToken : null,
      fbRefreshToken: user ? fbRefreshToken : null,
    });
    res.json(status);
  });

  // Backend MCP Endpoint (Streamable HTTP JSON-RPC 2.0)
  app.get('/api/mcp', handleBackendMcpInfo);
  app.post('/api/mcp', (req: Request, res: Response) => {
    void handleBackendMcpJsonRpc(req, res);
  });

  // MCP Hub Server Catalog (16 integrated MCP servers + user custom MCPs)
  app.get('/api/mcp/servers', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    const uid = user?.uid || 'local_workspace';
    const idToken = extractBearerToken(req);
    await listCustomMcpServersAsync(uid, idToken);
    const sessionId = String(req.query.sessionId ?? 'ctx_default');
    const session = getSession(sessionId) ?? createSessionRecord({ id: sessionId });
    const servers = resolveAllMcpServers(uid, session, Boolean(user));
    res.json({
      signedIn: Boolean(user),
      user: user ? { uid: user.uid, email: user.email, displayName: user.displayName } : null,
      servers,
    });
  });

  app.post('/api/mcp/servers/:serverId/toggle', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    const uid = user?.uid || 'local_workspace';
    const idToken = extractBearerToken(req);
    await listCustomMcpServersAsync(uid, idToken);
    const body = (req.body ?? {}) as { connected?: boolean; snapshot?: SessionState };
    const sessionId = body.snapshot?.id ?? 'ctx_default';
    const session = ensureHydratedSession(sessionId, body.snapshot);
    const targetId = req.params.serverId;

    if (targetId.startsWith('custom_')) {
      await toggleCustomMcpServerAsync(uid, targetId, Boolean(body.connected), idToken);
      res.json({
        connectedMcpServers: session.connectedMcpServers,
        servers: resolveAllMcpServers(uid, session, Boolean(user)),
      });
      return;
    }

    const current = resolveAllMcpServers(uid, session, Boolean(user));
    const currentSet = new Set(
      current.filter((s) => !s.isCustom && s.connected).map((s) => s.id),
    );
    if (body.connected) currentSet.add(targetId);
    else currentSet.delete(targetId);
    session.connectedMcpServers = [...currentSet];
    upsertSession(session);
    res.json({
      connectedMcpServers: session.connectedMcpServers,
      servers: resolveAllMcpServers(uid, session, Boolean(user)),
    });
  });

  app.post('/api/mcp/custom', async (req: Request, res: Response) => {
    try {
      const user = await resolveOptionalAccountUser(req);
      const uid = user?.uid || 'local_workspace';
      const idToken = extractBearerToken(req);
      await listCustomMcpServersAsync(uid, idToken);
      const body = (req.body ?? {}) as CustomMcpServerInput & { sessionId?: string };
      const outcome = await saveCustomMcpServerAsync(uid, body, idToken);
      const sessionId = String(body.sessionId ?? 'ctx_default');
      const session = getSession(sessionId) ?? createSessionRecord({ id: sessionId });
      res.json({
        ok: true,
        ...outcome,
        servers: resolveAllMcpServers(uid, session, Boolean(user)),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Unable to save custom MCP server.',
      });
    }
  });

  app.post('/api/mcp/custom/:serverId/test', async (req: Request, res: Response) => {
    try {
      const user = await resolveOptionalAccountUser(req);
      const uid = user?.uid || 'local_workspace';
      const idToken = extractBearerToken(req);
      await listCustomMcpServersAsync(uid, idToken);
      const outcome = await discoverCustomMcpTools(uid, req.params.serverId, idToken);
      const sessionId = String((req.body as { sessionId?: string } | undefined)?.sessionId ?? 'ctx_default');
      const session = getSession(sessionId) ?? createSessionRecord({ id: sessionId });
      res.json({
        ...outcome,
        servers: resolveAllMcpServers(uid, session, Boolean(user)),
      });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to probe custom MCP server.',
      });
    }
  });

  app.delete('/api/mcp/custom/:serverId', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    const uid = user?.uid || 'local_workspace';
    const idToken = extractBearerToken(req);
    await listCustomMcpServersAsync(uid, idToken);
    const deleted = await deleteCustomMcpServerAsync(uid, req.params.serverId, idToken);
    const sessionId = String(req.query.sessionId ?? 'ctx_default');
    const session = getSession(sessionId) ?? createSessionRecord({ id: sessionId });
    res.json({
      ok: deleted,
      servers: resolveAllMcpServers(uid, session, Boolean(user)),
    });
  });

  app.post('/api/mcp/custom/:serverId/pkce/start', async (req: Request, res: Response) => {
    try {
      const user = await resolveOptionalAccountUser(req);
      const uid = user?.uid || 'local_workspace';
      const idToken = extractBearerToken(req);
      await listCustomMcpServersAsync(uid, idToken);
      const { authorizeUrl } = await startCustomMcpPkceAuthorization(uid, req.params.serverId, req);
      res.json({ authorizeUrl });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Unable to start OAuth PKCE authorization.',
      });
    }
  });

  app.get('/api/mcp/custom/pkce/callback', async (req: Request, res: Response) => {
    const code = String(req.query.code ?? '');
    const stateParam = String(req.query.state ?? '');
    const errParam = String(req.query.error_description ?? req.query.error ?? '');
    if (errParam || !code || !stateParam) {
      const msg = errParam || 'Missing authorization code or state.';
      res.status(400).send(`<!DOCTYPE html><html><body style="font-family:sans-serif;padding:24px;background:#0b1120;color:#f8fafc">
        <h3>MCP PKCE Authorization Cancelled</h3><p>${msg.replace(/</g, '&lt;')}</p>
        <script>try{window.opener&&window.opener.postMessage({type:'cortex-custom-mcp-pkce',ok:false,message:${JSON.stringify(msg)}},'*')}catch{}setTimeout(()=>window.close(),1200)</script>
      </body></html>`);
      return;
    }
    const outcome = await completeCustomMcpPkceCallback(code, stateParam);
    res.status(outcome.ok ? 200 : 400).send(`<!DOCTYPE html><html><body style="font-family:sans-serif;padding:24px;background:#0b1120;color:#f8fafc">
      <h3>${outcome.ok ? 'Custom MCP Authorized' : 'PKCE Exchange Failed'}</h3>
      <p>${outcome.message.replace(/</g, '&lt;')}</p>
      <script>try{window.opener&&window.opener.postMessage({type:'cortex-custom-mcp-pkce',ok:${outcome.ok},serverId:${JSON.stringify(outcome.serverId || '')},message:${JSON.stringify(outcome.message)}},'*')}catch{}setTimeout(()=>window.close(),900)</script>
    </body></html>`);
  });

  app.post('/api/mcp/servers/:serverId/invoke', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    const uid = user?.uid || 'local_workspace';
    const idToken = extractBearerToken(req);
    await listCustomMcpServersAsync(uid, idToken);
    const body = (req.body ?? {}) as {
      toolName?: string;
      args?: Record<string, unknown>;
      sessionId?: string;
      snapshot?: SessionState;
    };
    const session = ensureHydratedSession(body.sessionId ?? body.snapshot?.id ?? 'ctx_default', body.snapshot);
    const resultRaw = await executeMcpServerTool(
      req.params.serverId,
      String(body.toolName ?? ''),
      body.args ?? {},
      {
        session,
        accountUser: user,
        callbacks: {
          onWorkspaceChange: () => {},
          onTodosChange: () => {},
          onPlanChange: () => {},
          onMemoryChange: () => {},
          onCordisChange: () => {},
        },
      },
    );
    upsertSession(session);
    if (user) {
      await recordMcpActivityForUser(
        user.uid,
        {
          toolName: `${req.params.serverId}/${String(body.toolName ?? 'invoke')}`,
          clientName: 'Cortex MCP Hub',
          status: 'success',
          summary: `Executed ${req.params.serverId} · ${String(body.toolName ?? '')}`,
          detail: resultRaw.slice(0, 600),
        },
        extractBearerToken(req),
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(resultRaw);
    } catch {
      parsed = { raw: resultRaw };
    }
    res.json({ result: parsed, files: session.files });
  });

  app.get('/api/storage/mode', (_req: Request, res: Response) => {
    const cfg = getPublicAdminStorageConfig();
    res.json({
      storageMode: cfg.storageMode,
      deviceOnline: isLiveDeviceConnected(),
      allowNewUsers: cfg.allowNewUsers,
      defaultUserMaxApps: cfg.defaultUserMaxApps,
    });
  });

  // Account Session Bridge & MCP Activities
  app.post('/api/account/session-bridge', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    recordManagedUserLogin(user);
    const body = (req.body ?? {}) as { fbRefreshToken?: string };
    const cleanRef = typeof body.fbRefreshToken === 'string' ? body.fbRefreshToken.trim() : undefined;
    const bearerIdToken = extractBearerToken(req);
    rememberUserFirebaseTokens(user.uid, {
      idToken: bearerIdToken,
      refreshToken: cleanRef,
    });
    setPreviewSessionCookie(req, res, user.uid, cleanRef);
    await syncProviderCookiesToCloud(req, user.uid, bearerIdToken || undefined).catch(() => false);
    const cfg = getPublicAdminStorageConfig();
    res.json({
      ok: true,
      storageMode: cfg.storageMode,
      deviceOnline: isLiveDeviceConnected(),
      signingSecretConfigured: isPersistentSigningSecretConfigured(),
    });
  });

  app.get('/api/account/sessions', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    const sessions = await listUserSessionsAsync(user.uid);
    res.json({ sessions });
  });

  app.post('/api/account/sessions/sync', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    recordManagedUserLogin(user);
    const body = (req.body ?? {}) as { sessions?: SessionState[] };
    const incoming = Array.isArray(body.sessions) ? body.sessions : [];
    const sessions = await syncUserSessionsAsync(user.uid, incoming);
    res.json({ ok: true, sessions });
  });

  app.delete('/api/account/sessions/:sessionId', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    const ok = await deleteUserSessionAsync(user.uid, req.params.sessionId);
    res.json({ ok });
  });

  app.get('/api/account/mcp-activities', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    const activities = await listMcpActivitiesForUserAsync(user.uid, extractBearerToken(req));
    res.json({ activities });
  });

  // Account-bound MCP Auth Tokens & Saved Apps
  app.post('/api/account/mcp-tokens', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in with Google to mint account-bound MCP tokens.' });
      return;
    }
    const body = (req.body ?? {}) as {
      label?: string;
      clientTarget?: 'gemini' | 'gpt' | 'claude' | 'universal';
      fbRefreshToken?: string;
    };
    const target =
      body.clientTarget === 'gemini' ||
      body.clientTarget === 'gpt' ||
      body.clientTarget === 'claude'
        ? body.clientTarget
        : 'universal';
    const { token, meta } = mintMcpBearerToken(
      user,
      String(body.label ?? `${target.toUpperCase()} MCP Token`),
      target,
      body.fbRefreshToken,
    );
    res.status(201).json({ token, meta });
  });

  app.post('/api/account/mcp-tokens/:id/revoke', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    if (!user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    revokeMcpTokenId(req.params.id);
    res.json({ ok: true, id: req.params.id });
  });

  app.get('/api/account/apps', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    const apps = await listAccountAppsForUserAsync(user.uid, extractBearerToken(req));
    res.json({ apps });
  });

  app.post('/api/account/apps/sync', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    recordManagedUserLogin(user);
    const policy = checkUserWriteAllowed(user.uid);
    const idToken = extractBearerToken(req);
    const body = (req.body ?? {}) as { apps?: AccountApp[] };
    if (policy.allowed) {
      const incoming = Array.isArray(body.apps) ? body.apps.slice(0, policy.maxApps) : [];
      syncAccountAppsFromClient(user.uid, incoming);
    }
    setPreviewSessionCookie(req, res, user.uid);
    const merged = await listAccountAppsForUserAsync(user.uid, idToken);
    const cfg = getPublicAdminStorageConfig();
    res.json({
      apps: merged,
      suspended: !policy.allowed,
      policyMessage: policy.reason,
      storageMode: cfg.storageMode,
      deviceOnline: isLiveDeviceConnected(),
    });
  });

  // Hidden Admin Personal Device Storage & Multi-User Database API (/settings/657)
  // Strictly restricted to tm702384@gmail.com
  app.get('/api/admin/storage/status', async (req: Request, res: Response) => {
    const admin = await resolveAdminUser(req, res);
    if (!admin) return;
    res.json({
      liveStatus: getLiveDeviceStatus(),
      config: getPublicAdminStorageConfig(),
    });
  });

  app.post('/api/admin/storage/device-stream', async (req: Request, res: Response) => {
    const admin = await resolveAdminUser(req, res);
    if (!admin) return;

    const body = (req.body ?? {}) as { deviceLabel?: string };
    const idToken = extractBearerToken(req);
    await hydrateAdminStorageFromCloud(admin.uid, idToken).catch(() => {});
    recordManagedUserLogin(admin);

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const writeCmd = (cmd: DeviceRelayCommand) => {
      if (res.writableEnded) return;
      res.write(`data: ${JSON.stringify(cmd)}\n\n`);
    };

    const reg = registerLiveDeviceConnection(
      String(body.deviceLabel || ''),
      writeCmd,
      () => {
        if (!res.writableEnded) {
          res.end();
        }
      },
    );

    writeCmd(reg.hello);

    const heartbeat = setInterval(() => {
      if (res.writableEnded) {
        clearInterval(heartbeat);
        reg.unregister();
        return;
      }
      reg.touchHeartbeat();
      res.write(`: heartbeat ${Date.now()}\n\n`);
    }, 15_000);

    req.on('close', () => {
      clearInterval(heartbeat);
      reg.unregister();
    });
  });

  app.post('/api/admin/storage/device-reply', async (req: Request, res: Response) => {
    const admin = await resolveAdminUser(req, res);
    if (!admin) return;
    const body = (req.body ?? {}) as {
      reqId?: string;
      ok?: boolean;
      result?: unknown;
      error?: string;
    };
    const reqId = String(body.reqId || '').trim();
    if (!reqId) {
      res.status(400).json({ error: 'reqId is required.' });
      return;
    }
    const matched = resolveDeviceRelayReply(reqId, {
      ok: body.ok !== false,
      result: body.result,
      error: body.error,
    });
    res.json({ ok: matched });
  });

  app.post('/api/admin/storage/ack-mutations', async (req: Request, res: Response) => {
    const admin = await resolveAdminUser(req, res);
    if (!admin) return;
    const body = (req.body ?? {}) as { ids?: string[] };
    const cleared = ackPendingDeviceMutations(Array.isArray(body.ids) ? body.ids : []);
    res.json({ ok: true, cleared, liveStatus: getLiveDeviceStatus() });
  });

  app.get('/api/admin/storage/pull', async (req: Request, res: Response) => {
    const admin = await resolveAdminUser(req, res);
    if (!admin) return;
    const idToken = extractBearerToken(req);
    await hydrateAdminStorageFromCloud(admin.uid, idToken);
    recordManagedUserLogin(admin);
    const exported = await listAllManagedUsersExport();
    res.json({
      adminEmail: admin.email,
      serverTime: Date.now(),
      ...exported,
    });
  });

  app.post('/api/admin/storage/config', async (req: Request, res: Response) => {
    const admin = await resolveAdminUser(req, res);
    if (!admin) return;
    try {
      const body = (req.body ?? {}) as Partial<AdminStorageConfig> & { remoteBridgeToken?: string };
      const config = updateAdminStorageConfig(body);
      void syncAdminStorageToCloud(admin.uid, extractBearerToken(req));
      res.json({ ok: true, config });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid admin storage configuration.' });
    }
  });

  app.post('/api/admin/storage/generate-token', async (req: Request, res: Response) => {
    const admin = await resolveAdminUser(req, res);
    if (!admin) return;
    try {
      const token = `cortex_dev_${randomUUID().replace(/-/g, '')}${Math.random().toString(36).slice(2, 10)}`;
      updateAdminStorageConfig({ remoteBridgeToken: token });
      void syncAdminStorageToCloud(admin.uid, extractBearerToken(req));
      res.json({ ok: true, token });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to generate token.' });
    }
  });

  // Cross-deployment Remote Bridge endpoints (e.g. Vercel reading from AI Studio preview or vice-versa)
  app.get('/api/admin/storage/remote-bridge/user-bundle', applyMcpPublicCors, async (req: Request, res: Response) => {
    const bearer = extractBearerToken(req);
    const validToken = isValidBridgeToken(bearer);
    let isAuthorized = validToken;
    if (!isAuthorized) {
      const user = await resolveOptionalAccountUser(req);
      isAuthorized = isAuthorizedAdminUser(user);
    }
    if (!isAuthorized) {
      res.status(403).json({ error: 'Unauthorized remote bridge access.' });
      return;
    }
    const uid = String(req.query.uid || '').trim();
    if (!uid) {
      res.status(400).json({ error: 'UID is required.' });
      return;
    }
    const bundle = getSingleUserBundleForAdmin(uid);
    res.json({ ok: true, bundle });
  });

  app.get('/api/admin/storage/remote-bridge/export-all', applyMcpPublicCors, async (req: Request, res: Response) => {
    const bearer = extractBearerToken(req);
    const validToken = isValidBridgeToken(bearer);
    let isAuthorized = validToken;
    if (!isAuthorized) {
      const user = await resolveOptionalAccountUser(req);
      isAuthorized = isAuthorizedAdminUser(user);
    }
    if (!isAuthorized) {
      res.status(403).json({ error: 'Unauthorized remote bridge access.' });
      return;
    }
    const exported = await listAllManagedUsersExport();
    res.json({ ok: true, ...exported });
  });

  app.post('/api/admin/storage/remote-bridge/mutation', applyMcpPublicCors, async (req: Request, res: Response) => {
    const bearer = extractBearerToken(req);
    const validToken = isValidBridgeToken(bearer);
    let isAuthorized = validToken;
    if (!isAuthorized) {
      const user = await resolveOptionalAccountUser(req);
      isAuthorized = isAuthorizedAdminUser(user);
    }
    if (!isAuthorized) {
      res.status(403).json({ error: 'Unauthorized remote bridge access.' });
      return;
    }
    const body = (req.body ?? {}) as { mutation?: DeviceBackendMutation };
    if (!body.mutation?.uid) {
      res.status(400).json({ error: 'Valid mutation is required.' });
      return;
    }
    notifyDeviceMutation(body.mutation);
    res.json({ ok: true });
  });

  app.post('/api/admin/storage/push-user', async (req: Request, res: Response) => {
    const admin = await resolveAdminUser(req, res);
    if (!admin) return;
    try {
      const body = (req.body ?? {}) as { bundle?: AdminUserBundle };
      if (!body.bundle?.user?.uid) {
        res.status(400).json({ error: 'Valid user bundle is required.' });
        return;
      }
      const outcome = await restoreUserBundleFromAdminDevice(body.bundle);
      res.json(outcome);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to serve user bundle.' });
    }
  });

  app.post('/api/admin/storage/push-all', async (req: Request, res: Response) => {
    const admin = await resolveAdminUser(req, res);
    if (!admin) return;
    try {
      const body = (req.body ?? {}) as { bundles?: AdminUserBundle[] };
      const list = Array.isArray(body.bundles) ? body.bundles : [];
      let totalApps = 0;
      let restoredUsers = 0;
      for (const b of list) {
        if (!b?.user?.uid) continue;
        const r = await restoreUserBundleFromAdminDevice(b);
        if (r.ok) {
          restoredUsers += 1;
          totalApps += r.appsRestored;
        }
      }
      res.json({ ok: true, restoredUsers, totalApps });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Bulk database restore failed.' });
    }
  });

  app.patch('/api/admin/storage/users/:uid', async (req: Request, res: Response) => {
    const admin = await resolveAdminUser(req, res);
    if (!admin) return;
    try {
      const body = (req.body ?? {}) as {
        suspended?: boolean;
        maxAppsOverride?: number | null;
        notes?: string;
      };
      const updated = updateManagedUserAdminFields(req.params.uid, body);
      void syncAdminStorageToCloud(admin.uid, extractBearerToken(req));
      res.json({ ok: true, user: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to update user record.' });
    }
  });

  app.delete('/api/admin/storage/users/:uid', async (req: Request, res: Response) => {
    const admin = await resolveAdminUser(req, res);
    if (!admin) return;
    try {
      const ok = await deleteManagedUserData(req.params.uid);
      void syncAdminStorageToCloud(admin.uid, extractBearerToken(req));
      res.json({ ok });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to delete user data.' });
    }
  });

  app.delete('/api/account/apps/:appId', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    const ok = await deleteAccountAppForUserAsync(user.uid, req.params.appId, extractBearerToken(req));
    res.json({ ok });
  });

  const handlePreviewRequest = async (req: Request, res: Response) => {
    const appId = String(req.params.appId ?? '').trim();
    const rawPreviewToken = String(req.query.preview_token ?? req.query.token ?? '').trim();
    const rawCookie = parseCookieValue(req, 'cortex_preview_session');

    let targetUid: string | null = null;
    let fbRefreshToken: string | undefined;
    let bearerIdToken: string | null = null;

    if (rawPreviewToken) {
      const tokenVerified = verifyPreviewToken(rawPreviewToken);
      if (tokenVerified && (tokenVerified.appId === appId || tokenVerified.appId === '*')) {
        targetUid = tokenVerified.uid;
        fbRefreshToken = tokenVerified.fbRefreshToken;
      }
    }

    if (!targetUid && rawCookie) {
      const cookieVerified = verifyPreviewSessionCookie(rawCookie);
      if (cookieVerified) {
        targetUid = cookieVerified.uid;
        fbRefreshToken = cookieVerified.fbRefreshToken;
      }
    }

    if (!targetUid) {
      const user = await resolveOptionalAccountUser(req);
      if (user) {
        targetUid = user.uid;
        bearerIdToken = extractBearerToken(req) || null;
      }
    }

    if (!targetUid) {
      res.status(401).send(
        '<!DOCTYPE html><html><body style="font-family:system-ui,sans-serif;padding:32px;background:#0b0f17;color:#f8fafc"><h2>Preview Link Requires Authorization</h2><p>Open Cortex and sign in with Google, or open the signed preview URL returned by the MCP tool.</p></body></html>',
      );
      return;
    }

    const effectiveIdToken =
      bearerIdToken || (await resolveFirebaseIdTokenForUid(targetUid, fbRefreshToken));
    const appRecord = await getAccountAppForUserAsync(targetUid, appId, effectiveIdToken);
    if (!appRecord) {
      res.status(404).send(
        '<!DOCTYPE html><html><body style="font-family:system-ui,sans-serif;padding:32px;background:#0b0f17;color:#f8fafc"><h2>Project Not Found</h2><p>This Cortex app could not be found in your account or has not synced yet.</p></body></html>',
      );
      return;
    }

    const html = await bundleWorkspacePreview(appRecord.files);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  };

  app.get('/api/account/apps/:appId/preview', (req: Request, res: Response) => {
    void handlePreviewRequest(req, res);
  });
  app.get('/api/apps/preview/:appId', (req: Request, res: Response) => {
    void handlePreviewRequest(req, res);
  });

  app.post('/api/account/apps/:appId/deploy-vercel', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    if (req.headers.origin && !isAllowedRequestOrigin(req)) {
      res.status(403).json({ error: 'Forbidden origin' });
      return;
    }
    const idToken = extractBearerToken(req);
    const appRecord = await getAccountAppForUserAsync(user.uid, req.params.appId, idToken);
    if (!appRecord) {
      res.status(404).json({ error: 'App not found' });
      return;
    }

    const vercelCreds = await getConnectedVercelCredentialsAsync({
      req,
      uid: user.uid,
      fbIdToken: idToken,
    });
    const vercelToken = vercelCreds?.accessToken || process.env['VERCEL_TOKEN']?.trim() || null;

    if (!vercelToken) {
      res.status(401).json({
        error: 'vercel_not_connected',
        authRequired: true,
        provider: 'vercel',
        message: 'Connect your Vercel account via OAuth 2.0 Authorization Code + PKCE to deploy.',
      });
      return;
    }

    try {
      const body = (req.body ?? {}) as { projectName?: string };
      let deployed: Awaited<ReturnType<typeof deployAppToVercelReal>>;
      try {
        deployed = await deployAppToVercelReal(
          vercelToken,
          appRecord,
          body.projectName,
          vercelCreds?.teamId,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Vercel deployment failed';
        const httpStatus = (err as { status?: number })?.status;
        if (httpStatus === 401 || (httpStatus === undefined && /401|unauthorized|invalid token|not authorized/i.test(msg))) {
          const rec = await recoverOrValidateProviderToken('vercel', {
            req,
            uid: user.uid,
            fbIdToken: idToken,
            failedToken: vercelToken,
            httpStatus,
            reason: msg,
          });
          if (rec.recovered && rec.token) {
            deployed = await deployAppToVercelReal(
              rec.token,
              appRecord,
              body.projectName,
              rec.teamId ?? vercelCreds?.teamId,
            );
          } else if (rec.invalidated) {
            res.status(401).json({
              error: 'vercel_not_connected',
              authRequired: true,
              provider: 'vercel',
              message: msg,
            });
            return;
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }
      await recordMcpActivityForUser(
        user.uid,
        {
          toolName: 'deploy_to_vercel',
          clientName: 'Cortex Vercel OAuth',
          status: 'success',
          summary: `Deployed "${appRecord.name}" live to ${deployed.deploymentUrl}`,
          appId: appRecord.id,
          appName: appRecord.name,
          detail: deployed.deploymentUrl,
        },
        idToken,
      );
      res.json({ ok: true, ...deployed });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Vercel deployment failed';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/account/apps/:appId/push-github', async (req: Request, res: Response) => {
    const user = await resolveOptionalAccountUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    if (req.headers.origin && !isAllowedRequestOrigin(req)) {
      res.status(403).json({ error: 'Forbidden origin' });
      return;
    }
    const idToken = extractBearerToken(req);
    const appRecord = await getAccountAppForUserAsync(user.uid, req.params.appId, idToken);
    if (!appRecord) {
      res.status(404).json({ error: 'App not found' });
      return;
    }

    const githubToken =
      (await getConnectedProviderTokenAsync('github', { req, uid: user.uid, fbIdToken: idToken })) ||
      process.env['GITHUB_TOKEN']?.trim() ||
      null;

    if (!githubToken) {
      res.status(401).json({
        error: 'github_not_connected',
        authRequired: true,
        provider: 'github',
        message: 'Connect your GitHub account via OAuth 2.0 Authorization Code + PKCE to push repositories.',
      });
      return;
    }

    try {
      const body = (req.body ?? {}) as { repositoryName?: string; visibility?: 'public' | 'private' };
      let pushed: Awaited<ReturnType<typeof pushAppToGithubReal>>;
      try {
        pushed = await pushAppToGithubReal(
          githubToken,
          appRecord,
          body.repositoryName,
          body.visibility === 'private' ? 'private' : 'public',
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'GitHub repository push failed';
        const httpStatus = (err as { status?: number })?.status;
        if (httpStatus === 401 || (httpStatus === undefined && /401|bad credentials|unauthorized|token expired|requires authentication/i.test(msg))) {
          const rec = await recoverOrValidateProviderToken('github', {
            req,
            uid: user.uid,
            fbIdToken: idToken,
            failedToken: githubToken,
            httpStatus,
            reason: msg,
          });
          if (rec.recovered && rec.token) {
            pushed = await pushAppToGithubReal(
              rec.token,
              appRecord,
              body.repositoryName,
              body.visibility === 'private' ? 'private' : 'public',
            );
          } else if (rec.invalidated) {
            res.status(401).json({
              error: 'github_not_connected',
              authRequired: true,
              provider: 'github',
              message: msg,
            });
            return;
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }
      await recordMcpActivityForUser(
        user.uid,
        {
          toolName: 'push_to_github',
          clientName: 'Cortex GitHub OAuth',
          status: 'success',
          summary: `Pushed "${appRecord.name}" to ${pushed.repoUrl}`,
          appId: appRecord.id,
          appName: appRecord.name,
          detail: pushed.repoUrl,
        },
        idToken,
      );
      res.json({ ok: true, ...pushed });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'GitHub repository push failed';
      res.status(400).json({ error: msg });
    }
  });

  app.get('/api/presets', (_req: Request, res: Response) => {
    res.json({ presets: Object.values(PRESETS) });
  });

  app.get('/api/tools', (req: Request, res: Response) => {
    const presetParam = String(req.query.presetId ?? 'cordis') as AgentPresetId;
    const presetId = PRESETS[presetParam] ? presetParam : 'cordis';
    const temp = createSessionRecord({ id: '__catalog', presetId });
    const { ctx, tools } = composeHarnessContext(temp, {
      onWorkspaceChange: () => {},
      onTodosChange: () => {},
      onPlanChange: () => {},
      onMemoryChange: () => {},
      onCordisChange: () => {},
    });
    const catalog = tools.list().map((t) => ({
      name: t.name,
      category: t.category,
      isWrite: t.isWrite,
      description: t.description,
    }));
    ctx.dispose();
    res.json({ presetId, tools: catalog });
  });

  app.post('/api/tools/verify', async (_req: Request, res: Response) => {
    const results = await verifyAllHarnessTools();
    res.json({
      ok: results.every((r) => r.status === 'passed'),
      total: results.length,
      passed: results.filter((r) => r.status === 'passed').length,
      results,
    });
  });

  app.get('/api/memory', (_req: Request, res: Response) => {
    res.json({ memory: getGlobalMemory() });
  });

  app.post('/api/memory', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      key?: string;
      value?: string;
      pinned?: boolean;
      remove?: boolean;
      globalMemorySnapshot?: Record<string, MemoryEntry>;
    };
    hydrateGlobalMemory(body.globalMemorySnapshot);
    const key = String(body.key ?? '').trim();
    if (!key) {
      res.status(400).json({ error: 'Memory key is required' });
      return;
    }
    const memory = body.remove
      ? deleteGlobalMemoryEntry(key)
      : setGlobalMemoryEntry(key, String(body.value ?? ''), body.pinned !== false);
    res.json({ memory });
  });

  app.get('/api/sessions', (_req: Request, res: Response) => {
    const all = listSessions().map((s) => refreshSessionPlugins(s));
    res.json({ sessions: all, globalMemory: getGlobalMemory() });
  });

  app.post('/api/sessions', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      title?: string;
      presetId?: AgentPresetId;
      permissionPreset?: PermissionPreset;
    };
    const created = createSessionRecord({
      title: body.title,
      presetId: body.presetId && PRESETS[body.presetId] ? body.presetId : 'standard',
      permissionPreset: body.permissionPreset ?? 'auto',
    });
    refreshSessionPlugins(created);
    res.status(201).json({ session: created });
  });

  app.get('/api/sessions/:id', (req: Request, res: Response) => {
    const session = getSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    refreshSessionPlugins(session);
    res.json({ session });
  });

  app.patch('/api/sessions/:id', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      title?: string;
      presetId?: AgentPresetId;
      permissionPreset?: PermissionPreset;
      disabledTools?: string[];
      snapshot?: SessionState;
    };
    const session = ensureHydratedSession(req.params.id, body.snapshot);
    if (body.title !== undefined) session.title = body.title;
    if (body.presetId && PRESETS[body.presetId]) session.presetId = body.presetId;
    if (body.permissionPreset) session.permissionPreset = body.permissionPreset;
    if (Array.isArray(body.disabledTools)) session.disabledTools = body.disabledTools;
    refreshSessionPlugins(session);
    res.json({ session });
  });

  app.delete('/api/sessions/:id', (req: Request, res: Response) => {
    const ok = deleteSession(req.params.id);
    res.json({ ok });
  });

  app.put('/api/sessions/:id/files', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      path?: string;
      content?: string;
      snapshot?: SessionState;
    };
    const path = String(body.path ?? '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!path) {
      res.status(400).json({ error: 'File path is required' });
      return;
    }
    const session = ensureHydratedSession(req.params.id, body.snapshot);
    session.files[path] = {
      path,
      content: String(body.content ?? ''),
      language: detectLanguage(path),
      updatedAt: Date.now(),
    };
    upsertSession(session);
    res.json({ files: session.files });
  });

  app.delete('/api/sessions/:id/files', (req: Request, res: Response) => {
    const path = String(req.query.path ?? '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
    const session = getSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    delete session.files[path];
    upsertSession(session);
    res.json({ files: session.files });
  });

  app.post('/api/sessions/:id/terminal', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { command?: string; snapshot?: SessionState };
    const session = ensureHydratedSession(req.params.id, body.snapshot);
    const entry = await runTerminalCommand(session, String(body.command ?? ''));
    upsertSession(session);
    res.json({ entry, files: session.files });
  });

  app.post('/api/sessions/:id/plugins', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      plugin?: CustomPluginSpec;
      snapshot?: SessionState;
    };
    if (!body.plugin?.toolName || !body.plugin?.handlerCode) {
      res.status(400).json({ error: 'Invalid plugin specification' });
      return;
    }
    const session = ensureHydratedSession(req.params.id, body.snapshot);
    const cleanTool = body.plugin.toolName.replace(/[^a-z0-9_]/gi, '_').toLowerCase();
    const spec: CustomPluginSpec = {
      ...body.plugin,
      id: body.plugin.id || `custom/${cleanTool}`,
      toolName: cleanTool,
      enabled: body.plugin.enabled ?? true,
      createdAt: body.plugin.createdAt || Date.now(),
    };
    const idx = session.customPlugins.findIndex((p) => p.id === spec.id);
    if (idx >= 0) session.customPlugins[idx] = spec;
    else session.customPlugins.push(spec);
    refreshSessionPlugins(session);
    res.json({ session });
  });

  app.patch('/api/sessions/:id/plugins/:pluginId', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { enabled?: boolean; remove?: boolean; snapshot?: SessionState };
    const session = ensureHydratedSession(req.params.id, body.snapshot);
    const pluginId = decodeURIComponent(req.params.pluginId);
    if (body.remove) {
      session.customPlugins = session.customPlugins.filter((p) => p.id !== pluginId);
    } else if (typeof body.enabled === 'boolean') {
      session.customPlugins = session.customPlugins.map((p) =>
        p.id === pluginId ? { ...p, enabled: body.enabled as boolean } : p,
      );
    }
    refreshSessionPlugins(session);
    res.json({ session });
  });

  app.post('/api/sessions/:id/memory', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      key?: string;
      value?: string;
      scope?: 'global' | 'session';
      pinned?: boolean;
      remove?: boolean;
      snapshot?: SessionState;
      globalMemorySnapshot?: Record<string, MemoryEntry>;
    };
    const session = ensureHydratedSession(req.params.id, body.snapshot, body.globalMemorySnapshot);
    const key = String(body.key ?? '').trim();
    if (!key) {
      res.status(400).json({ error: 'Memory key is required' });
      return;
    }
    const scope = body.scope === 'global' ? 'global' : 'session';
    if (scope === 'global') {
      if (body.remove) deleteGlobalMemoryEntry(key);
      else setGlobalMemoryEntry(key, String(body.value ?? ''), body.pinned !== false);
    } else {
      if (body.remove) {
        delete session.memory[key];
      } else {
        session.memory[key] = {
          key,
          value: String(body.value ?? ''),
          scope: 'session',
          pinned: body.pinned !== false,
          updatedAt: Date.now(),
        };
      }
      upsertSession(session);
    }
    res.json({ memory: session.memory, globalMemory: getGlobalMemory() });
  });

  app.post('/api/sessions/:id/checkpoints', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { name?: string; description?: string; snapshot?: SessionState };
    const session = ensureHydratedSession(req.params.id, body.snapshot);
    const clonedFiles: Record<string, WorkspaceFile> = {};
    for (const [k, v] of Object.entries(session.files)) {
      clonedFiles[k] = { ...v };
    }
    const checkpoint: WorkspaceCheckpoint = {
      id: `cp_${randomUUID().slice(0, 8)}`,
      name: String(body.name ?? `Snapshot ${(session.checkpoints?.length ?? 0) + 1}`).trim(),
      description: String(body.description ?? '').trim(),
      fileCount: Object.keys(clonedFiles).length,
      files: clonedFiles,
      createdAt: Date.now(),
    };
    session.checkpoints = [checkpoint, ...(session.checkpoints ?? [])].slice(0, 20);
    upsertSession(session);
    res.json({ checkpoints: session.checkpoints, checkpoint });
  });

  app.post('/api/sessions/:id/checkpoints/:cpId/restore', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { snapshot?: SessionState };
    const session = ensureHydratedSession(req.params.id, body.snapshot);
    const cp = (session.checkpoints ?? []).find((c) => c.id === req.params.cpId);
    if (!cp) {
      res.status(404).json({ error: 'Checkpoint not found' });
      return;
    }
    const restored: Record<string, WorkspaceFile> = {};
    for (const [k, v] of Object.entries(cp.files)) {
      restored[k] = { ...v };
    }
    session.files = restored;
    upsertSession(session);
    res.json({ files: session.files, checkpoints: session.checkpoints });
  });

  app.post('/api/sessions/:id/bundle-check', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { snapshot?: SessionState };
    const session = ensureHydratedSession(req.params.id, body.snapshot);
    const { ctx, tools } = composeHarnessContext(session, {
      onWorkspaceChange: () => {},
      onTodosChange: () => {},
      onPlanChange: () => {},
      onMemoryChange: () => {},
      onCordisChange: () => {},
    });
    const checker = tools.get('bundle_check');
    if (!checker) {
      ctx.dispose();
      res.json({ checked: 0, allValid: true, diagnostics: [] });
      return;
    }
    const raw = await checker.execute({});
    ctx.dispose();
    res.json(JSON.parse(raw));
  });

  app.post('/api/sessions/:id/preview', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { files?: SessionState['files'] };
    const session = getSession(req.params.id);
    const files = body.files ?? session?.files ?? {};
    const html = await bundleWorkspacePreview(files);
    res.json({ html });
  });

  app.post('/api/sessions/:id/run', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      prompt?: string;
      deeperResearch?: boolean;
      snapshot?: SessionState;
      globalMemorySnapshot?: Record<string, MemoryEntry>;
    };
    const prompt = String(body.prompt ?? '').trim();
    if (!prompt) {
      res.status(400).json({ error: 'Prompt is required' });
      return;
    }

    const accountUser = await resolveOptionalAccountUser(req);
    const session = ensureHydratedSession(req.params.id, body.snapshot, body.globalMemorySnapshot);

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const sendEvent = (event: StreamEvent) => {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      await runAgentTurn(session, prompt, sendEvent, {
        deeperResearch: Boolean(body.deeperResearch),
        accountUser,
      });
      upsertSession(session);
    } catch (err) {
      sendEvent({
        type: 'error',
        message: err instanceof Error ? err.message : 'Run failed',
      });
    } finally {
      res.end();
    }
  });

  app.post('/api/sessions/:id/approve', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { approvalId?: string; approved?: boolean };
    if (!body.approvalId) {
      res.status(400).json({ error: 'approvalId is required' });
      return;
    }
    const ok = resolveApproval(body.approvalId, Boolean(body.approved));
    res.json({ ok });
  });

  app.post('/api/sessions/:id/cancel', (req: Request, res: Response) => {
    const ok = abortSessionRun(req.params.id);
    res.json({ ok });
  });

  return app;
}
