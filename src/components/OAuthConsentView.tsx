import React, { useEffect, useMemo, useRef, useState } from 'react';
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
  Sparkles,
  Terminal,
  Wrench,
} from 'lucide-react';
import { CortexLogoMark } from './CortexOrb.tsx';
import { McpAppIcon } from './McpAppIcons.tsx';
import { useProviderOAuth } from '../lib/oauthPopup.ts';
import type { CustomConsentPage, OAuthProviderId } from '../../shared/types.ts';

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
  consentId?: string;
  scopes: string[];
}

type PublicConsentPage = Omit<CustomConsentPage, 'ownerId'>;

const SCOPE_LABELS: Record<string, { title: string; detail: string; icon: React.ReactNode }> = {
  'mcp:tools': {
    title: 'Run MCP tools',
    detail: 'Execute authorized tools and read scoped workspace metadata',
    icon: <Wrench className="h-4 w-4 text-[#7C68EE]" />,
  },
  'mcp:apps': {
    title: 'Create & manage account apps',
    detail: 'Build, inspect, preview, and deploy web apps saved to your account',
    icon: <FolderGit2 className="h-4 w-4 text-[#7C68EE]" />,
  },
  'mcp:terminal': {
    title: 'Sandboxed terminal & bundler',
    detail: 'Run workspace commands and HTML/Vite/React preview builds on your apps',
    icon: <Terminal className="h-4 w-4 text-[#7C68EE]" />,
  },
};

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeLogoForHtml(raw?: string): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'))) {
      return u.toString();
    }
  } catch {
    // Ignore invalid URL
  }
  return '';
}

function interpolateConsentHtml(
  template: string,
  page: PublicConsentPage,
  ctx: {
    scopes: string[];
    redirectHost: string;
    userEmail: string;
    userName: string;
  },
): string {
  const safeLogo = escapeHtml(safeLogoForHtml(page.logoUrl));
  const conditionsHtml =
    page.conditions.length > 0
      ? `<ul>${page.conditions.map((c) => `<li>${escapeHtml(c)}</li>`).join('')}</ul>`
      : '';
  const scopesText = ctx.scopes.map((s) => escapeHtml(s)).join(', ');

  return template
    .replaceAll('{{APP_NAME}}', escapeHtml(page.name))
    .replaceAll('{{TAGLINE}}', escapeHtml(page.tagline || ''))
    .replaceAll('{{APP_DESCRIPTION}}', escapeHtml(page.description || ''))
    .replaceAll('{{LOGO_URL}}', safeLogo)
    .replaceAll('{{REDIRECT_HOST}}', escapeHtml(ctx.redirectHost))
    .replaceAll('{{SCOPES}}', scopesText)
    .replaceAll('{{CONDITIONS_HTML}}', conditionsHtml)
    .replaceAll('{{USER_EMAIL}}', escapeHtml(ctx.userEmail))
    .replaceAll('{{USER_NAME}}', escapeHtml(ctx.userName))
    .replaceAll('{{CONSENT_ID}}', escapeHtml(page.id))
    .replaceAll('{{ACCENT_COLOR}}', escapeHtml(page.accentColor || '#7C68EE'))
    .replaceAll('{{APPROVE_LABEL}}', escapeHtml(page.approveLabel || 'Allow Access'))
    .replaceAll('{{DENY_LABEL}}', escapeHtml(page.denyLabel || 'Deny'));
}

export const OAuthConsentView: React.FC<OAuthConsentViewProps> = ({
  authUser,
  authLoading,
  onSignIn,
  onSignOut,
}) => {
  const params = useMemo(() => new URLSearchParams(window.location.search), []);

  const clientId = params.get('client_id') ?? '';
  const consentId = params.get('consent_id') ?? '';
  const isPreviewMode = params.get('preview') === '1';
  const redirectUri = params.get('redirect_uri') ?? '';
  const responseType = params.get('response_type') ?? '';
  const codeChallenge = params.get('code_challenge') ?? '';
  const codeChallengeMethod = params.get('code_challenge_method') ?? '';
  const state = params.get('state') ?? '';
  const scope = params.get('scope') ?? 'mcp:tools mcp:apps mcp:terminal';
  const resource = params.get('resource') ?? '';

  const hasClientOAuthParams = Boolean(clientId || redirectUri || codeChallenge);

  const [validating, setValidating] = useState(hasClientOAuthParams);
  const [validation, setValidation] = useState<ValidationResult | null>(null);
  const [customPage, setCustomPage] = useState<PublicConsentPage | null>(null);
  const [loadingCustomPage, setLoadingCustomPage] = useState(Boolean(consentId));
  const [conditionsAccepted, setConditionsAccepted] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [previewNotice, setPreviewNotice] = useState<string | null>(null);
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

  useEffect(() => {
    if (!consentId) {
      setCustomPage(null);
      setLoadingCustomPage(false);
      return;
    }
    let cancelled = false;
    async function loadBranding() {
      setLoadingCustomPage(true);
      try {
        const res = await fetch(`/api/oauth/consent-pages/public/${encodeURIComponent(consentId)}`);
        const data = (await res.json()) as { consentPage?: PublicConsentPage; error?: string };
        if (cancelled) return;
        if (res.ok && data.consentPage) {
          setCustomPage(data.consentPage);
        } else {
          setErrorText((prev) => prev || data.error || 'Custom PKCE consent page not found.');
        }
      } catch {
        if (!cancelled) {
          setErrorText((prev) => prev || 'Unable to load custom PKCE consent page.');
        }
      } finally {
        if (!cancelled) setLoadingCustomPage(false);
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
  }, [hasClientOAuthParams]);

  const handleApprove = async () => {
    if (isPreviewMode && !hasClientOAuthParams) {
      setPreviewNotice('Preview mode: Approve clicked. Real PKCE redirects happen when invoked by an MCP client.');
      return;
    }
    if (!authUser || !validation || submitting) return;
    if (customPage && customPage.conditions.length > 0 && customPage.requireConditionsCheck && !conditionsAccepted) {
      setErrorText('Please review and accept the authorization conditions before continuing.');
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
          consent_id: consentId || undefined,
          redirect_uri: redirectUri,
          response_type: responseType,
          code_challenge: codeChallenge,
          code_challenge_method: codeChallengeMethod,
          state,
          scope,
          resource: resource || undefined,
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
  };

  const handleDeny = () => {
    if (isPreviewMode && !hasClientOAuthParams) {
      setPreviewNotice('Preview mode: Cancel/Deny clicked.');
      return;
    }
    if (!validation || !redirectUri) return;
    try {
      const target = new URL(redirectUri);
      target.searchParams.set('error', 'access_denied');
      target.searchParams.set('error_description', 'User denied access.');
      if (state) target.searchParams.set('state', state);
      window.location.assign(target.toString());
    } catch {
      window.location.assign('/');
    }
  };

  // Verified postMessage bridge for sandboxed custom HTML consent templates
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!iframeRef.current?.contentWindow || event.source !== iframeRef.current.contentWindow) {
        return;
      }
      const payload = event.data as { type?: string; action?: string } | null;
      if (!payload || payload.type !== 'cortex-consent-action') return;
      if (payload.action === 'approve') {
        void handleApprove();
      } else if (payload.action === 'deny') {
        handleDeny();
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  });

  const copyValue = (key: string, value: string) => {
    void navigator.clipboard.writeText(value);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1500);
  };

  const displayScopes = validation?.scopes?.length
    ? validation.scopes
    : customPage?.scopes?.length
      ? customPage.scopes
      : scope.split(/\s+/).filter(Boolean);

  const effectiveRedirectHost = validation?.redirectHost || 'mcp-client.example/callback';
  const accentColor = customPage?.accentColor || '#7C68EE';

  const cardSurfaceClass = useMemo(() => {
    if (!customPage) {
      return 'border-slate-200/90 bg-white dark:border-slate-800 dark:bg-[#111827]';
    }
    if (customPage.themeMode === 'dark') {
      return 'border-slate-800 bg-[#0F172A] text-slate-100';
    }
    if (customPage.themeMode === 'indigo') {
      return 'border-indigo-900/60 bg-gradient-to-b from-[#17153B] to-[#0F172A] text-slate-100';
    }
    return 'border-slate-200/90 bg-white text-slate-900';
  }, [customPage]);

  const isCustomDark = customPage?.themeMode === 'dark' || customPage?.themeMode === 'indigo';

  const interpolatedCustomHtml = useMemo(() => {
    if (!customPage || customPage.designMode !== 'custom_html' || !customPage.customHtml) {
      return '';
    }
    return interpolateConsentHtml(customPage.customHtml, customPage, {
      scopes: displayScopes,
      redirectHost: effectiveRedirectHost,
      userEmail: authUser?.email || 'user@example.com',
      userName: authUser?.displayName || 'Signed-in User',
    });
  }, [authUser, customPage, displayScopes, effectiveRedirectHost]);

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

  const showConsentCard = hasClientOAuthParams || isPreviewMode || Boolean(customPage);
  const canSubmitApproval = Boolean(
    (validation && authUser) || (isPreviewMode && !hasClientOAuthParams),
  );
  const needsConditionsCheck = Boolean(
    customPage && customPage.conditions.length > 0 && customPage.requireConditionsCheck,
  );

  return (
    <div className="flex min-h-dvh w-full items-center justify-center bg-gradient-to-br from-[#EFEAF9] via-[#F5F5F7] to-[#EAE7F5] p-4 dark:from-[#080B12] dark:via-[#0B0F17] dark:to-[#0E1120]">
      <div className={`w-full max-w-xl rounded-2xl border p-5 sm:p-6 shadow-[0_24px_60px_rgba(15,23,42,0.12)] ${cardSurfaceClass}`}>
        {/* Top Branded Header */}
        <div className={`flex items-center justify-between gap-3 border-b pb-4 ${isCustomDark ? 'border-slate-800' : 'border-slate-100 dark:border-slate-800'}`}>
          <div className="flex min-w-0 items-center gap-3">
            {customPage?.logoUrl ? (
              <img
                src={customPage.logoUrl}
                alt={customPage.name}
                className="h-9 w-9 shrink-0 rounded-xl border border-slate-200/80 bg-white object-contain p-0.5 dark:border-slate-700"
              />
            ) : (
              <CortexLogoMark size={28} />
            )}
            <div className="min-w-0">
              <div className="truncate font-display text-sm sm:text-base font-semibold">
                {customPage ? customPage.name : 'OAuth 2.0 Authorization Center'}
              </div>
              <div className={`flex flex-wrap items-center gap-1.5 text-[11px] ${isCustomDark ? 'text-slate-400' : 'text-slate-500 dark:text-slate-400'}`}>
                <span>{customPage?.tagline || 'Authorization Code Flow'}</span>
                <span>·</span>
                <span className="font-mono" style={{ color: accentColor }}>PKCE S256</span>
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <a
              href="/"
              className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium ${
                isCustomDark
                  ? 'border-slate-700 text-slate-300 hover:bg-slate-800'
                  : 'border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
              }`}
            >
              <ArrowLeft className="h-3 w-3" />
              <span>Workspace</span>
            </a>
            <ShieldCheck className="h-5 w-5" style={{ color: accentColor }} />
          </div>
        </div>

        {/* Account Banner (always kept trusted outside custom HTML sandboxes) */}
        <div className="mt-4">
          {!authUser ? (
            <div className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed p-3.5 ${
              isCustomDark
                ? 'border-slate-700 bg-slate-900/60 text-slate-300'
                : 'border-slate-300 bg-slate-50/80 text-slate-600 dark:border-slate-700 dark:bg-slate-900/50 dark:text-slate-300'
            }`}>
              <div className="text-xs">
                Sign in with Google via Firebase Authentication to authorize{' '}
                <strong>{customPage?.name || validation?.clientName || 'your MCP client'}</strong>.
              </div>
              <button
                type="button"
                disabled={authLoading}
                onClick={() => void onSignIn()}
                style={{ backgroundColor: accentColor }}
                className="inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-medium text-white shadow-xs hover:opacity-90 disabled:opacity-50 cursor-pointer"
              >
                <LogIn className="h-3.5 w-3.5" />
                <span>{authLoading ? 'Signing in...' : 'Sign in with Google'}</span>
              </button>
            </div>
          ) : (
            <div className={`flex items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 ${
              isCustomDark
                ? 'border-slate-800 bg-slate-900/60'
                : 'border-slate-200 bg-slate-50/70 dark:border-slate-800 dark:bg-slate-900/60'
            }`}>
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
                  <div className="truncate font-semibold">{authUser.displayName || 'Signed in'}</div>
                  <div className={`truncate text-[11px] ${isCustomDark ? 'text-slate-400' : 'text-slate-500 dark:text-slate-400'}`}>
                    {authUser.email}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void onSignOut()}
                className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium cursor-pointer ${
                  isCustomDark
                    ? 'border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700'
                    : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                }`}
              >
                <LogOut className="h-3 w-3" />
                <span>Switch</span>
              </button>
            </div>
          )}
        </div>

        {/* Provider OAuth cards (shown for standard Cortex dashboard / no custom consent_id) */}
        {!customPage && !consentId && (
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

        {/* OAuth PKCE Consent Flow (Default or Custom Branded / Custom HTML) */}
        {showConsentCard && (
          <div className={`mt-5 border-t pt-5 ${isCustomDark ? 'border-slate-800' : 'border-slate-100 dark:border-slate-800'}`}>
            {loadingCustomPage || validating ? (
              <div className={`py-6 text-center text-xs ${isCustomDark ? 'text-slate-400' : 'text-slate-500 dark:text-slate-400'}`}>
                Verifying PKCE S256 challenge and loading consent configuration...
              </div>
            ) : hasClientOAuthParams && !validation ? (
              <div className="flex items-start gap-3 rounded-xl border border-rose-200 bg-rose-50/70 p-4 text-xs text-rose-800 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
                <div className="space-y-1">
                  <div className="font-semibold">Invalid client authorization request</div>
                  <p className="leading-relaxed">{errorText || 'Missing or invalid OAuth parameters.'}</p>
                </div>
              </div>
            ) : customPage?.designMode === 'custom_html' && interpolatedCustomHtml ? (
              <div className="space-y-4">
                {isPreviewMode && !hasClientOAuthParams && (
                  <div className="flex items-center gap-2 rounded-xl border border-indigo-200 bg-indigo-50/80 px-3 py-2 text-xs text-indigo-800 dark:border-indigo-900/60 dark:bg-indigo-950/40 dark:text-indigo-200">
                    <Sparkles className="h-3.5 w-3.5 shrink-0" />
                    <span>Preview Mode · Sandboxed custom HTML template (PKCE {codeChallengeMethod || 'S256'})</span>
                  </div>
                )}

                <iframe
                  ref={iframeRef}
                  sandbox="allow-scripts"
                  srcDoc={interpolatedCustomHtml}
                  title={`Custom PKCE Consent - ${customPage.name}`}
                  className="min-h-[340px] w-full rounded-xl border border-slate-200 bg-white dark:border-slate-800"
                />

                {customPage.conditions.length > 0 && customPage.requireConditionsCheck && (
                  <label className={`flex items-start gap-2.5 rounded-xl border p-3 text-xs cursor-pointer ${
                    isCustomDark
                      ? 'border-slate-800 bg-slate-900/60 text-slate-200'
                      : 'border-slate-200 bg-slate-50/70 text-slate-700 dark:border-slate-800 dark:bg-slate-900/50 dark:text-slate-200'
                  }`}>
                    <input
                      type="checkbox"
                      checked={conditionsAccepted}
                      onChange={(e) => setConditionsAccepted(e.target.checked)}
                      className="mt-0.5 h-4 w-4 rounded border-slate-300"
                    />
                    <span>I have read and agree to the authorization conditions above.</span>
                  </label>
                )}

                {previewNotice && (
                  <div className="rounded-xl border border-emerald-200 bg-emerald-50/80 px-3.5 py-2.5 text-xs text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-200">
                    {previewNotice}
                  </div>
                )}

                {errorText && (
                  <div className="rounded-xl border border-rose-200 bg-rose-50/70 px-3.5 py-2.5 text-xs text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
                    {errorText}
                  </div>
                )}

                {canSubmitApproval && (
                  <div className="flex flex-col-reverse sm:flex-row gap-2.5">
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={handleDeny}
                      className={`inline-flex min-h-[44px] flex-1 items-center justify-center rounded-xl border px-4 py-2 text-xs font-medium disabled:opacity-50 cursor-pointer ${
                        isCustomDark
                          ? 'border-slate-700 text-slate-200 hover:bg-slate-800'
                          : 'border-slate-200 text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
                      }`}
                    >
                      {customPage.denyLabel || 'Deny'}
                    </button>
                    <button
                      type="button"
                      disabled={submitting || (needsConditionsCheck && !conditionsAccepted)}
                      onClick={() => void handleApprove()}
                      style={{ backgroundColor: accentColor }}
                      className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-xs font-medium text-white shadow-sm hover:opacity-90 disabled:opacity-50 cursor-pointer"
                    >
                      <span>{submitting ? 'Authorizing...' : customPage.approveLabel || 'Allow Access'}</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-4">
                {isPreviewMode && !hasClientOAuthParams && (
                  <div className="flex items-center gap-2 rounded-xl border border-indigo-200 bg-indigo-50/80 px-3 py-2 text-xs text-indigo-800 dark:border-indigo-900/60 dark:bg-indigo-950/40 dark:text-indigo-200">
                    <Sparkles className="h-3.5 w-3.5 shrink-0" />
                    <span>Consent Page Preview · Powered by Firebase Auth + Cortex PKCE SDK</span>
                  </div>
                )}

                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h2 className="font-display text-base font-semibold">
                      Authorize {customPage?.name || validation?.clientName || 'MCP Client'}
                    </h2>
                    <p className={`mt-0.5 text-xs leading-relaxed ${isCustomDark ? 'text-slate-300' : 'text-slate-500 dark:text-slate-400'}`}>
                      {customPage?.description || (
                        <>
                          Grant access and return to{' '}
                          <span className="font-mono font-medium">{effectiveRedirectHost}</span>
                        </>
                      )}
                    </p>
                    {customPage && (
                      <p className={`mt-1 text-[11px] ${isCustomDark ? 'text-slate-400' : 'text-slate-500 dark:text-slate-400'}`}>
                        Callback host: <span className="font-mono">{effectiveRedirectHost}</span>
                      </p>
                    )}
                  </div>
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 font-mono text-[10.5px] text-emerald-700 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-300">
                    PKCE {codeChallengeMethod || 'S256'} Verified
                  </div>
                </div>

                {/* Scopes Box */}
                <div className={`space-y-2 rounded-xl border p-3.5 ${
                  isCustomDark
                    ? 'border-slate-800 bg-slate-900/50'
                    : 'border-slate-200/80 bg-slate-50/70 dark:border-slate-800 dark:bg-slate-900/50'
                }`}>
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Requested Permissions &amp; Scopes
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
                            <div className="text-xs font-medium">{info.title}</div>
                            <div className={`text-[11px] ${isCustomDark ? 'text-slate-400' : 'text-slate-500 dark:text-slate-400'}`}>
                              {info.detail}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Custom Conditions Box */}
                {customPage && customPage.conditions.length > 0 && (
                  <div className={`space-y-2.5 rounded-xl border p-3.5 ${
                    isCustomDark
                      ? 'border-slate-800 bg-slate-900/50'
                      : 'border-slate-200/80 bg-slate-50/70 dark:border-slate-800 dark:bg-slate-900/50'
                  }`}>
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                      Authorization Conditions
                    </div>
                    <ul className={`list-disc space-y-1 pl-4 text-xs ${isCustomDark ? 'text-slate-300' : 'text-slate-600 dark:text-slate-300'}`}>
                      {customPage.conditions.map((cond, idx) => (
                        <li key={`${idx}-${cond.slice(0, 12)}`}>{cond}</li>
                      ))}
                    </ul>
                    {customPage.requireConditionsCheck && (
                      <label className="flex items-start gap-2 pt-1 text-xs cursor-pointer">
                        <input
                          type="checkbox"
                          checked={conditionsAccepted}
                          onChange={(e) => setConditionsAccepted(e.target.checked)}
                          className="mt-0.5 h-4 w-4 rounded border-slate-300"
                        />
                        <span>I agree to the conditions listed above.</span>
                      </label>
                    )}
                  </div>
                )}

                {previewNotice && (
                  <div className="rounded-xl border border-emerald-200 bg-emerald-50/80 px-3.5 py-2.5 text-xs text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-200">
                    {previewNotice}
                  </div>
                )}

                {errorText && (
                  <div className="rounded-xl border border-rose-200 bg-rose-50/70 px-3.5 py-2.5 text-xs text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
                    {errorText}
                  </div>
                )}

                {canSubmitApproval && (
                  <div className="flex flex-col-reverse sm:flex-row gap-2.5">
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={handleDeny}
                      className={`inline-flex min-h-[44px] flex-1 items-center justify-center rounded-xl border px-4 py-2 text-xs font-medium disabled:opacity-50 cursor-pointer ${
                        isCustomDark
                          ? 'border-slate-700 text-slate-200 hover:bg-slate-800'
                          : 'border-slate-200 text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
                      }`}
                    >
                      {customPage?.denyLabel || 'Deny'}
                    </button>
                    <button
                      type="button"
                      disabled={submitting || (needsConditionsCheck && !conditionsAccepted)}
                      onClick={() => void handleApprove()}
                      style={{ backgroundColor: accentColor }}
                      className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-xs font-medium text-white shadow-sm hover:opacity-90 disabled:opacity-50 cursor-pointer"
                    >
                      <span>{submitting ? 'Authorizing...' : customPage?.approveLabel || 'Allow Access'}</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}

                {(customPage?.termsUrl || customPage?.privacyUrl || customPage?.footerNote) && (
                  <div className={`flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-[11px] ${
                    isCustomDark ? 'border-slate-800 text-slate-400' : 'border-slate-100 text-slate-500 dark:border-slate-800 dark:text-slate-400'
                  }`}>
                    <span>{customPage.footerNote || 'Secured by Firebase Auth + Cortex PKCE SDK'}</span>
                    <div className="flex items-center gap-3">
                      {customPage.termsUrl && (
                        <a href={customPage.termsUrl} target="_blank" rel="noreferrer" className="underline hover:opacity-80">
                          Terms
                        </a>
                      )}
                      {customPage.privacyUrl && (
                        <a href={customPage.privacyUrl} target="_blank" rel="noreferrer" className="underline hover:opacity-80">
                          Privacy
                        </a>
                      )}
                    </div>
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
