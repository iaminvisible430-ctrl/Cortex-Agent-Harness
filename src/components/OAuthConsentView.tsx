import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FolderGit2,
  KeyRound,
  Lock,
  LogIn,
  LogOut,
  ShieldCheck,
  Terminal,
  Wrench,
} from 'lucide-react';
import { CortexLogoMark } from './CortexOrb.tsx';
import { McpAppIcon } from './McpAppIcons.tsx';
import { useProviderOAuth } from '../lib/oauthPopup.ts';
import type {
  ConsentDesignMode,
  ConsentThemeMode,
  OAuthProviderId,
} from '../../shared/types.ts';

interface OAuthConsentViewProps {
  authUser: User | null;
  authLoading: boolean;
  onSignIn: () => Promise<void>;
  onSignOut: () => Promise<void>;
}

interface ValidationResult {
  valid: boolean;
  clientName: string;
  redirectHost: string;
  scopes: string[];
  consentId?: string;
}

interface PublicConsentBranding {
  id: string;
  name: string;
  tagline: string;
  description: string;
  logoUrl?: string;
  accentColor: string;
  themeMode: ConsentThemeMode;
  scopes: string[];
  conditions: string[];
  requireConditionsCheck: boolean;
  approveLabel: string;
  denyLabel: string;
  termsUrl?: string;
  privacyUrl?: string;
  footerNote?: string;
  designMode: ConsentDesignMode;
  customHtml?: string;
}

function escapeHtml(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function sanitizeImageSrc(raw?: string): string {
  const val = (raw ?? '').trim();
  if (!val) return '';
  if (/^https?:\/\//i.test(val)) return val;
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=]+$/i.test(val)) return val;
  return '';
}

function sanitizeHttpUrl(raw?: string): string {
  const val = (raw ?? '').trim();
  if (!val) return '';
  return /^https?:\/\//i.test(val) ? val : '';
}

const SCOPE_LABELS: Record<string, { title: string; detail: string; icon: React.ReactNode }> = {
  'mcp:tools': {
    title: 'Run Cortex MCP tools',
    detail: 'Execute web search, Vercel/GitHub deployment tools, and read workspace metadata',
    icon: <Wrench className="h-4 w-4 text-[#7C68EE]" />,
  },
  'mcp:apps': {
    title: 'Create & manage account apps',
    detail: 'Build, inspect, preview, and deploy web apps saved to your Cortex account',
    icon: <FolderGit2 className="h-4 w-4 text-[#7C68EE]" />,
  },
  'mcp:terminal': {
    title: 'Sandboxed terminal & bundler',
    detail: 'Run workspace commands and HTML/Vite/React preview builds on your apps',
    icon: <Terminal className="h-4 w-4 text-[#7C68EE]" />,
  },
};

export const OAuthConsentView: React.FC<OAuthConsentViewProps> = ({
  authUser,
  authLoading,
  onSignIn,
  onSignOut,
}) => {
  const params = useMemo(() => new URLSearchParams(window.location.search), []);

  const clientId = params.get('client_id') ?? '';
  const redirectUri = params.get('redirect_uri') ?? '';
  const responseType = params.get('response_type') ?? '';
  const codeChallenge = params.get('code_challenge') ?? '';
  const codeChallengeMethod = params.get('code_challenge_method') ?? '';
  const state = params.get('state') ?? '';
  const scope = params.get('scope') ?? 'mcp:tools mcp:apps mcp:terminal';
  const resource = params.get('resource') ?? '';
  const consentId = (params.get('consent_id') ?? '').trim();
  const isPreviewMode = params.get('preview') === '1';

  const hasClientOAuthParams = Boolean(clientId || redirectUri || codeChallenge || (consentId && isPreviewMode));

  const [validating, setValidating] = useState(hasClientOAuthParams);
  const [validation, setValidation] = useState<ValidationResult | null>(null);
  const [customBranding, setCustomBranding] = useState<PublicConsentBranding | null>(null);
  const [conditionsAccepted, setConditionsAccepted] = useState(false);
  const [previewNotice, setPreviewNotice] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showVercelTokenForm, setShowVercelTokenForm] = useState(false);
  const [vercelTokenInput, setVercelTokenInput] = useState('');

  const iframeRef = useRef<HTMLIFrameElement>(null);

  const {
    status: providerStatus,
    loadingProvider,
    error: providerError,
    setupHint,
    clearMessages,
    connectProvider,
    connectVercelToken,
    disconnect,
  } = useProviderOAuth(authUser);

  // Fetch optional hosted custom consent page branding (?consent_id=...)
  useEffect(() => {
    if (!consentId) {
      setCustomBranding(null);
      return;
    }
    let cancelled = false;
    async function loadBranding() {
      try {
        const res = await fetch(`/api/oauth/consent-pages/public/${encodeURIComponent(consentId)}`);
        if (!res.ok) return;
        const data = (await res.json()) as { page?: PublicConsentBranding };
        if (!cancelled && data.page) {
          setCustomBranding(data.page);
          setConditionsAccepted(!data.page.requireConditionsCheck || !data.page.conditions?.length);
        }
      } catch {
        // Fallback to default consent UI
      }
    }
    void loadBranding();
    return () => {
      cancelled = true;
    };
  }, [consentId]);

  useEffect(() => {
    if (!hasClientOAuthParams) {
      setValidating(false);
      return;
    }
    if (isPreviewMode && consentId) {
      let redirectHost = 'preview.cortex.local';
      try {
        if (redirectUri) redirectHost = new URL(redirectUri).host || redirectHost;
      } catch {
        // Keep preview host
      }
      setValidation({
        valid: true,
        clientName: customBranding?.name || 'Hosted PKCE Preview Client',
        redirectHost,
        scopes: customBranding?.scopes?.length
          ? customBranding.scopes
          : scope.split(/\s+/).filter(Boolean),
        consentId,
      });
      setValidating(false);
      return;
    }

    let cancelled = false;
    async function validate() {
      setValidating(true);
      setErrorText(null);
      try {
        const res = await fetch(`/api/oauth/validate${window.location.search}`);
        const data = (await res.json()) as ValidationResult & {
          error?: string;
          error_description?: string;
        };
        if (cancelled) return;
        if (!res.ok || !data.valid) {
          setValidation(null);
          setErrorText(data.error_description || data.error || 'Invalid OAuth authorization request.');
        } else {
          setValidation(data);
        }
      } catch (err) {
        if (!cancelled) {
          setValidation(null);
          setErrorText(err instanceof Error ? err.message : 'Unable to verify OAuth client request.');
        }
      } finally {
        if (!cancelled) setValidating(false);
      }
    }
    void validate();
    return () => {
      cancelled = true;
    };
  }, [consentId, customBranding, hasClientOAuthParams, isPreviewMode, redirectUri, scope]);

  const requiresConditionAgreement = Boolean(
    customBranding?.requireConditionsCheck && (customBranding.conditions?.length ?? 0) > 0,
  );

  const handleApprove = useCallback(async () => {
    if (!validation || submitting) return;
    if (isPreviewMode) {
      setPreviewNotice('Preview mode: Authorization simulated cleanly (no external redirect occurred).');
      return;
    }
    if (!authUser) {
      setErrorText('Please sign in with Google before approving access.');
      return;
    }
    if (requiresConditionAgreement && !conditionsAccepted) {
      setErrorText('Please review and accept the stated consent conditions first.');
      return;
    }

    setSubmitting(true);
    setErrorText(null);
    try {
      const idToken = await authUser.getIdToken();
      const res = await fetch('/api/oauth/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idToken,
          fbRefreshToken: authUser.refreshToken || undefined,
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: responseType,
          code_challenge: codeChallenge,
          code_challenge_method: codeChallengeMethod,
          state,
          scope,
          resource: resource || undefined,
          consent_id: consentId || undefined,
        }),
      });
      const data = (await res.json()) as {
        redirectTo?: string;
        error?: string;
        error_description?: string;
      };
      if (!res.ok || !data.redirectTo) {
        setErrorText(data.error_description || data.error || 'Authorization approval failed.');
        setSubmitting(false);
        return;
      }
      window.location.assign(data.redirectTo);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Failed to complete authorization.');
      setSubmitting(false);
    }
  }, [
    authUser,
    clientId,
    codeChallenge,
    codeChallengeMethod,
    conditionsAccepted,
    consentId,
    isPreviewMode,
    redirectUri,
    requiresConditionAgreement,
    resource,
    responseType,
    scope,
    state,
    submitting,
    validation,
  ]);

  const handleDeny = useCallback(() => {
    if (isPreviewMode) {
      setPreviewNotice('Preview mode: Deny action simulated cleanly.');
      return;
    }
    if (!validation || !redirectUri) return;
    try {
      const target = new URL(redirectUri);
      target.searchParams.set('error', 'access_denied');
      target.searchParams.set('error_description', 'User denied access to Cortex MCP.');
      if (state) target.searchParams.set('state', state);
      window.location.assign(target.toString());
    } catch {
      window.location.assign('/');
    }
  }, [isPreviewMode, redirectUri, state, validation]);

  // Listen for sandboxed custom HTML consent postMessage triggers ONLY from our iframeRef
  useEffect(() => {
    if (customBranding?.designMode !== 'custom_html') return;
    const onMessage = (event: MessageEvent) => {
      if (!iframeRef.current?.contentWindow || event.source !== iframeRef.current.contentWindow) {
        return;
      }
      const msg = event.data as { type?: unknown } | null;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'cortex-oauth-approve') {
        void handleApprove();
      } else if (msg.type === 'cortex-oauth-deny') {
        handleDeny();
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [customBranding?.designMode, handleApprove, handleDeny]);

  const copyValue = (key: string, value: string) => {
    void navigator.clipboard.writeText(value);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1500);
  };

  const displayScopes = customBranding?.scopes?.length
    ? customBranding.scopes
    : validation?.scopes?.length
      ? validation.scopes
      : ['mcp:tools', 'mcp:apps', 'mcp:terminal'];

  const safeLogoUrl = sanitizeImageSrc(customBranding?.logoUrl);
  const safeTermsUrl = sanitizeHttpUrl(customBranding?.termsUrl);
  const safePrivacyUrl = sanitizeHttpUrl(customBranding?.privacyUrl);
  const accentColor = customBranding?.accentColor || '#7C68EE';

  const interpolatedCustomHtml = useMemo(() => {
    if (customBranding?.designMode !== 'custom_html' || !customBranding.customHtml) return '';
    const conditionsList = customBranding.conditions ?? [];
    const conditionsHtml =
      conditionsList.length > 0
        ? `<ul class="conditions">${conditionsList.map((c) => `<li>${escapeHtml(c)}</li>`).join('')}</ul>`
        : '';
    const logoImg = safeLogoUrl
      ? `<img src="${escapeHtml(safeLogoUrl)}" alt="${escapeHtml(customBranding.name)}" />`
      : '';
    return customBranding.customHtml
      .replaceAll('{{APP_NAME}}', escapeHtml(customBranding.name || validation?.clientName || 'MCP Client'))
      .replaceAll('{{TAGLINE}}', escapeHtml(customBranding.tagline || 'OAuth 2.1 PKCE Consent'))
      .replaceAll('{{APP_DESCRIPTION}}', escapeHtml(customBranding.description || ''))
      .replaceAll('{{LOGO_URL}}', escapeHtml(safeLogoUrl))
      .replaceAll('{{LOGO_IMG}}', logoImg)
      .replaceAll('{{ACCENT_COLOR}}', escapeHtml(accentColor))
      .replaceAll('{{REDIRECT_HOST}}', escapeHtml(validation?.redirectHost || 'client.mcp'))
      .replaceAll('{{SCOPES}}', escapeHtml(displayScopes.join(', ')))
      .replaceAll('{{CONDITIONS_HTML}}', conditionsHtml)
      .replaceAll('{{USER_EMAIL}}', escapeHtml(authUser?.email || 'Not signed in'))
      .replaceAll('{{USER_NAME}}', escapeHtml(authUser?.displayName || authUser?.email || 'Guest'))
      .replaceAll('{{CONSENT_ID}}', escapeHtml(customBranding.id))
      .replaceAll('{{APPROVE_LABEL}}', escapeHtml(customBranding.approveLabel || 'Allow Access'))
      .replaceAll('{{DENY_LABEL}}', escapeHtml(customBranding.denyLabel || 'Deny'));
  }, [accentColor, authUser, customBranding, displayScopes, safeLogoUrl, validation]);

  const shellSurfaceClass =
    customBranding?.themeMode === 'dark'
      ? 'bg-[#070B12] text-slate-100'
      : customBranding?.themeMode === 'light'
        ? 'bg-[#F8FAFC] text-slate-900'
        : 'cortex-oauth-shell bg-gradient-to-br from-[#EFEAF9] via-[#F5F5F7] to-[#EAE7F5] dark:from-[#080B12] dark:via-[#0B0F17] dark:to-[#0E1120]';

  const cardSurfaceClass =
    customBranding?.themeMode === 'dark'
      ? 'border-slate-800 bg-[#0F172A] text-slate-100'
      : customBranding?.themeMode === 'light'
        ? 'border-slate-200 bg-white text-slate-900'
        : 'cortex-oauth-card border-slate-200/90 bg-white dark:border-slate-800 dark:bg-[#111827]';

  const renderProviderCard = (provider: OAuthProviderId) => {
    const info = provider === 'github' ? providerStatus?.github : providerStatus?.vercel;
    const title = provider === 'github' ? 'GitHub' : 'Vercel';
    const isConnecting = loadingProvider === provider;
    const isTokenMode = provider === 'vercel' && info?.authMode !== 'integration';
    const callbackUrl =
      info?.callbackUrl ||
      (typeof window !== 'undefined' ? `${window.location.origin}/auth/${provider}/callback` : '');

    const onActionClick = () => {
      clearMessages();
      if (isTokenMode) {
        setShowVercelTokenForm((prev) => !prev);
      } else {
        void connectProvider(provider);
      }
    };

    const handleVercelSubmit = async (e: React.FormEvent) => {
      e.preventDefault();
      if (!vercelTokenInput.trim()) return;
      const ok = await connectVercelToken(vercelTokenInput);
      if (ok) {
        setVercelTokenInput('');
        setShowVercelTokenForm(false);
      }
    };

    return (
      <div
        key={provider}
        className="rounded-xl border border-slate-200/90 bg-slate-50/70 p-3.5 dark:border-slate-800 dark:bg-slate-900/60"
      >
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <McpAppIcon id={provider} size="sm" />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-white">
                <span>{provider === 'github' ? 'GitHub OAuth 2.0' : 'Vercel Deployment'}</span>
                <span className="rounded bg-[#ECE8FF] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#5B49E6] dark:bg-[#7C68EE]/20 dark:text-[#C4B5FD]">
                  {provider === 'github'
                    ? 'PKCE S256'
                    : info?.authMode === 'integration'
                      ? 'Integration'
                      : 'Client Token'}
                </span>
              </div>
              {info?.connected && info.account ? (
                <div className="flex items-center gap-1.5 text-[11px] text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 className="h-3 w-3 shrink-0" />
                  <span className="truncate font-medium">
                    @{info.account.username}
                    {info.account.email ? ` · ${info.account.email}` : ''}
                  </span>
                </div>
              ) : (
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  {provider === 'github'
                    ? 'Authorize popup to create & push repos'
                    : isTokenMode
                      ? 'Connect personal Vercel token to deploy live sites'
                      : 'Authorize popup to deploy live sites'}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {info?.connected ? (
              <>
                <button
                  type="button"
                  disabled={isConnecting}
                  onClick={onActionClick}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  {isConnecting ? 'Connecting...' : isTokenMode ? 'Switch Token' : 'Reconnect'}
                </button>
                <button
                  type="button"
                  onClick={() => void disconnect(provider)}
                  className="rounded-lg border border-rose-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-rose-600 hover:bg-rose-50 cursor-pointer dark:border-rose-900/50 dark:bg-slate-800 dark:text-rose-400"
                >
                  Disconnect
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={isConnecting}
                onClick={onActionClick}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#111827] px-3 py-1.5 text-[11px] font-medium text-white shadow-xs hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE] dark:hover:bg-[#6B56E6]"
              >
                <Lock className="h-3 w-3" />
                <span>
                  {isConnecting
                    ? isTokenMode
                      ? 'Verifying...'
                      : 'Waiting for popup...'
                    : isTokenMode
                      ? 'Add Vercel Token'
                      : `Authorize ${title}`}
                </span>
              </button>
            )}
          </div>
        </div>

        {isTokenMode && showVercelTokenForm && (
          <form onSubmit={(e) => void handleVercelSubmit(e)} className="mt-3 space-y-2 border-t border-slate-200/80 pt-3 dark:border-slate-800">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="text-slate-600 dark:text-slate-300">
                Paste a Vercel token from <span className="font-mono">vercel.com/account/tokens</span>:
              </span>
              <a
                href="https://vercel.com/account/tokens"
                target="_blank"
                rel="noreferrer"
                className="inline-flex shrink-0 items-center gap-1 font-medium text-sky-600 hover:underline dark:text-sky-400"
              >
                <span>Get token</span>
                <ExternalLink className="h-3 w-3" />
              </a>
            </div>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="password"
                value={vercelTokenInput}
                onChange={(e) => setVercelTokenInput(e.target.value)}
                placeholder="Paste Vercel access token..."
                autoComplete="off"
                className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-base sm:text-xs font-mono text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
              <button
                type="submit"
                disabled={isConnecting || !vercelTokenInput.trim()}
                className="inline-flex items-center justify-center gap-1 rounded-lg bg-[#111827] px-3 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE]"
              >
                <Check className="h-3.5 w-3.5" />
                <span>{isConnecting ? 'Verifying...' : 'Verify & Connect'}</span>
              </button>
            </div>
          </form>
        )}

        {!isTokenMode && (
          <div className="mt-2.5 flex items-center justify-between gap-2 rounded-lg border border-slate-200/80 bg-white px-2.5 py-1.5 font-mono text-[10.5px] text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
            <span className="truncate">Callback: {callbackUrl}</span>
            <button
              type="button"
              onClick={() => copyValue(`cb_${provider}`, callbackUrl)}
              className="shrink-0 text-slate-400 hover:text-slate-700 cursor-pointer dark:hover:text-slate-200"
              title="Copy callback URL"
            >
              {copiedKey === `cb_${provider}` ? (
                <Check className="h-3 w-3 text-emerald-500" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className={`flex min-h-dvh w-full items-center justify-center p-4 ${shellSurfaceClass}`}>
      <div className={`w-full max-w-xl rounded-2xl border p-5 sm:p-6 shadow-[0_24px_60px_rgba(15,23,42,0.1)] ${cardSurfaceClass}`}>
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-slate-100 pb-4 dark:border-slate-800">
          <div className="flex items-center gap-3">
            {safeLogoUrl ? (
              <img
                src={safeLogoUrl}
                alt={customBranding?.name || 'App logo'}
                className="h-8 w-8 rounded-lg border border-slate-200 object-cover dark:border-slate-700"
              />
            ) : (
              <CortexLogoMark size={28} />
            )}
            <div>
              <div className="font-display text-sm sm:text-base font-semibold text-slate-900 dark:text-white">
                {customBranding?.name || 'OAuth 2.0 Authorization Center'}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                <span>{customBranding?.tagline || 'Authorization Code Flow'}</span>
                <span>·</span>
                <span className="font-mono" style={{ color: accentColor }}>
                  PKCE S256
                </span>
                <span>·</span>
                <span>Powered by Cortex &amp; Firebase</span>
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <a
              href="/"
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-[11px] font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <ArrowLeft className="h-3 w-3" />
              <span>Workspace</span>
            </a>
            <ShieldCheck className="h-5 w-5" style={{ color: accentColor }} />
          </div>
        </div>

        {/* Account Banner */}
        <div className="mt-4">
          {!authUser ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-slate-300 bg-slate-50/80 p-3.5 dark:border-slate-700 dark:bg-slate-900/50">
              <div className="text-xs text-slate-600 dark:text-slate-300">
                Sign in with Google to bind OAuth connections and authorize PKCE MCP access to your Firebase account.
              </div>
              <button
                type="button"
                disabled={authLoading}
                onClick={() => void onSignIn()}
                className="inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-xl bg-[#111827] px-3.5 py-2 text-xs font-medium text-white shadow-xs hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE] dark:hover:bg-[#6B56E6]"
              >
                <LogIn className="h-3.5 w-3.5" />
                <span>{authLoading ? 'Signing in...' : 'Sign in with Google'}</span>
              </button>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 dark:border-slate-800 dark:bg-slate-900/60">
              <div className="flex min-w-0 items-center gap-2.5">
                {authUser.photoURL ? (
                  <img
                    src={authUser.photoURL}
                    alt={authUser.displayName || 'Account'}
                    className="h-7 w-7 shrink-0 rounded-full object-cover"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#ECE8FF] text-xs font-semibold text-[#6D5DF6]">
                    {(authUser.displayName || authUser.email || 'U')[0]?.toUpperCase()}
                  </span>
                )}
                <div className="min-w-0 text-xs">
                  <div className="truncate font-semibold text-slate-900 dark:text-white">
                    {authUser.displayName || 'Signed in'}
                  </div>
                  <div className="truncate text-[11px] text-slate-500 dark:text-slate-400">{authUser.email}</div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void onSignOut()}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
              >
                <LogOut className="h-3 w-3" />
                <span>Switch</span>
              </button>
            </div>
          )}
        </div>

        {/* Third-Party Provider OAuth 2.0 + PKCE Popup Connections (hidden during branded consent preview unless needed) */}
        {!customBranding && (
          <div className="mt-5 space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                <KeyRound className="h-3.5 w-3.5 text-[#7C68EE]" />
                <span>GitHub &amp; Vercel OAuth 2.0 + PKCE (Popup)</span>
              </div>
              <span className="font-mono text-[10.5px] text-slate-400">response_type=code</span>
            </div>

            <div className="grid grid-cols-1 gap-2.5">
              {renderProviderCard('github')}
              {renderProviderCard('vercel')}
            </div>

            {providerError && (
              <div className="rounded-xl border border-rose-200 bg-rose-50/70 px-3.5 py-2.5 text-xs text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
                {providerError}
              </div>
            )}

            {setupHint && (
              <div className="rounded-xl border border-amber-200 bg-amber-50/80 p-3.5 text-xs text-amber-900 space-y-1.5 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
                <div className="font-semibold">{setupHint.message}</div>
                <div className="text-[11px] leading-relaxed">
                  Add <code className="font-mono">{setupHint.missingEnv.join(' & ')}</code> in Settings → Secrets and register callback URL:{' '}
                  <code className="font-mono break-all">{setupHint.callbackUrl}</code>
                </div>
              </div>
            )}
          </div>
        )}

        {/* External MCP Client Authorization Consent */}
        {hasClientOAuthParams && (
          <div className="mt-5 border-t border-slate-100 pt-5 dark:border-slate-800">
            {previewNotice && (
              <div className="mb-4 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs text-emerald-900 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-200">
                {previewNotice}
              </div>
            )}

            {validating ? (
              <div className="py-6 text-center text-xs text-slate-500 dark:text-slate-400">
                Verifying external MCP client registration and PKCE S256 challenge...
              </div>
            ) : !validation ? (
              <div className="flex items-start gap-3 rounded-xl border border-rose-200 bg-rose-50/70 p-4 text-xs text-rose-800 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
                <div className="space-y-1">
                  <div className="font-semibold">Invalid client authorization request</div>
                  <p className="leading-relaxed">{errorText || 'Missing or invalid OAuth parameters.'}</p>
                </div>
              </div>
            ) : customBranding?.designMode === 'custom_html' && interpolatedCustomHtml ? (
              <div className="space-y-3">
                <iframe
                  ref={iframeRef}
                  title={`${customBranding.name} Consent`}
                  sandbox="allow-scripts"
                  srcDoc={interpolatedCustomHtml}
                  className="h-[460px] w-full rounded-xl border border-slate-200 bg-white dark:border-slate-800"
                />
                {errorText && (
                  <div className="rounded-xl border border-rose-200 bg-rose-50/70 px-3.5 py-2.5 text-xs text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
                    {errorText}
                  </div>
                )}
                {(authUser || isPreviewMode) && (
                  <div className="flex flex-col-reverse sm:flex-row gap-2.5">
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={handleDeny}
                      className="inline-flex min-h-[40px] flex-1 items-center justify-center rounded-xl border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                    >
                      {customBranding.denyLabel || 'Deny'}
                    </button>
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() => void handleApprove()}
                      style={{ backgroundColor: accentColor }}
                      className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-xs font-medium text-white shadow-sm hover:opacity-95 disabled:opacity-50 cursor-pointer"
                    >
                      <span>{submitting ? 'Authorizing...' : customBranding.approveLabel || 'Allow Access'}</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                      Authorize {customBranding?.name || validation.clientName}
                    </h2>
                    <p className="mt-0.5 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                      {customBranding?.description || 'Grant access to your Cortex MCP server and return to'}{' '}
                      <span className="font-mono text-slate-700 dark:text-slate-200">
                        {validation.redirectHost}
                      </span>
                    </p>
                  </div>
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 font-mono text-[10.5px] text-emerald-700 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-300">
                    PKCE {codeChallengeMethod || 'S256'} Verified
                  </div>
                </div>

                <div className="space-y-2 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3.5 dark:border-slate-800 dark:bg-slate-900/50">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Requested MCP Scopes
                  </div>
                  <div className="space-y-2 pt-1">
                    {displayScopes.map((sc) => {
                      const info = SCOPE_LABELS[sc] ?? {
                        title: sc,
                        detail: 'Authorized MCP scope',
                        icon: <CheckCircle2 className="h-4 w-4" style={{ color: accentColor }} />,
                      };
                      return (
                        <div key={sc} className="flex items-start gap-2.5">
                          <div className="mt-0.5 shrink-0">{info.icon}</div>
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-slate-800 dark:text-slate-100">
                              {info.title}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              {info.detail}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {customBranding && customBranding.conditions.length > 0 && (
                  <div className="space-y-2 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3.5 dark:border-slate-800 dark:bg-slate-900/50">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                      Access Conditions
                    </div>
                    <ul className="list-disc space-y-1 pl-4 text-xs text-slate-600 dark:text-slate-300">
                      {customBranding.conditions.map((cond, idx) => (
                        <li key={idx}>{cond}</li>
                      ))}
                    </ul>
                    {customBranding.requireConditionsCheck && (
                      <label className="mt-2 flex items-center gap-2 pt-1 text-xs font-medium text-slate-800 cursor-pointer dark:text-slate-200">
                        <input
                          type="checkbox"
                          checked={conditionsAccepted}
                          onChange={(e) => setConditionsAccepted(e.target.checked)}
                          className="h-4 w-4 accent-[#7C68EE]"
                        />
                        <span>I agree to these access conditions</span>
                      </label>
                    )}
                  </div>
                )}

                {(safeTermsUrl || safePrivacyUrl || customBranding?.footerNote) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                    <span>{customBranding?.footerNote}</span>
                    <div className="flex items-center gap-3">
                      {safeTermsUrl && (
                        <a href={safeTermsUrl} target="_blank" rel="noreferrer" className="underline hover:text-slate-800 dark:hover:text-slate-200">
                          Terms
                        </a>
                      )}
                      {safePrivacyUrl && (
                        <a href={safePrivacyUrl} target="_blank" rel="noreferrer" className="underline hover:text-slate-800 dark:hover:text-slate-200">
                          Privacy
                        </a>
                      )}
                    </div>
                  </div>
                )}

                {errorText && (
                  <div className="rounded-xl border border-rose-200 bg-rose-50/70 px-3.5 py-2.5 text-xs text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
                    {errorText}
                  </div>
                )}

                {(authUser || isPreviewMode) && (
                  <div className="flex flex-col-reverse sm:flex-row gap-2.5">
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={handleDeny}
                      className="inline-flex min-h-[44px] flex-1 items-center justify-center rounded-xl border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                    >
                      {customBranding?.denyLabel || 'Deny'}
                    </button>
                    <button
                      type="button"
                      disabled={submitting || (requiresConditionAgreement && !conditionsAccepted)}
                      onClick={() => void handleApprove()}
                      style={customBranding ? { backgroundColor: accentColor } : undefined}
                      className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-[#111827] px-4 py-2 text-xs font-medium text-white shadow-sm hover:opacity-95 disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE]"
                    >
                      <span>
                        {submitting
                          ? 'Authorizing...'
                          : customBranding?.approveLabel || 'Allow Access'}
                      </span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
