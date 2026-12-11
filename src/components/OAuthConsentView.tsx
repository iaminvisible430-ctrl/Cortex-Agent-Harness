import React, { useEffect, useMemo, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  FolderGit2,
  LogIn,
  LogOut,
  ShieldCheck,
  Terminal,
  Wrench,
} from 'lucide-react';
import { CortexLogoMark } from './CortexOrb.tsx';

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
}

const SCOPE_LABELS: Record<string, { title: string; detail: string; icon: React.ReactNode }> = {
  'mcp:tools': {
    title: 'Run Cortex MCP tools',
    detail: 'Execute web search and read workspace tool metadata',
    icon: <Wrench className="h-4 w-4 text-[#7C68EE]" />,
  },
  'mcp:apps': {
    title: 'Create & manage account apps',
    detail: 'Build, inspect, and update web apps saved to your Cortex account',
    icon: <FolderGit2 className="h-4 w-4 text-[#7C68EE]" />,
  },
  'mcp:terminal': {
    title: 'Sandboxed terminal & bundler',
    detail: 'Run workspace commands and esbuild preview checks on your apps',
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

  const [validating, setValidating] = useState(true);
  const [validation, setValidation] = useState<ValidationResult | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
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
  }, []);

  const handleApprove = async () => {
    if (!authUser || !validation || submitting) return;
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
  };

  const displayScopes = validation?.scopes?.length
    ? validation.scopes
    : ['mcp:tools', 'mcp:apps', 'mcp:terminal'];

  return (
    <div className="flex min-h-dvh w-full items-center justify-center bg-gradient-to-br from-[#EFEAF9] via-[#F5F5F7] to-[#EAE7F5] p-4 dark:from-[#080B12] dark:via-[#0B0F17] dark:to-[#0E1120]">
      <div className="w-full max-w-md rounded-2xl border border-slate-200/90 bg-white p-6 shadow-[0_20px_50px_rgba(15,23,42,0.08)] dark:border-slate-800 dark:bg-[#111827]">
        <div className="flex items-center justify-between gap-3 border-b border-slate-100 pb-4 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <CortexLogoMark size={26} />
            <div>
              <div className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                Cortex MCP Authorization
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                OAuth 2.1 + PKCE Protected Resource
              </div>
            </div>
          </div>
          <ShieldCheck className="h-5 w-5 text-[#7C68EE]" />
        </div>

        {validating ? (
          <div className="py-10 text-center text-sm text-slate-500 dark:text-slate-400">
            Verifying client registration and PKCE challenge...
          </div>
        ) : !validation ? (
          <div className="mt-5 space-y-4">
            <div className="flex items-start gap-3 rounded-xl border border-rose-200 bg-rose-50/70 p-4 text-xs text-rose-800 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
              <div className="space-y-1">
                <div className="font-semibold">Invalid authorization request</div>
                <p className="leading-relaxed">{errorText || 'Missing or invalid OAuth parameters.'}</p>
              </div>
            </div>
            <a
              href="/"
              className="inline-flex min-h-[42px] w-full items-center justify-center rounded-xl border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              Return to Cortex Workspace
            </a>
          </div>
        ) : (
          <div className="mt-5 space-y-5">
            <div className="space-y-1.5">
              <h1 className="font-display text-lg font-semibold text-slate-900 dark:text-white">
                Authorize {validation.clientName}
              </h1>
              <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                This application wants to connect to your Cortex Backend MCP server and return to{' '}
                <span className="font-mono text-slate-700 dark:text-slate-200">
                  {validation.redirectHost}
                </span>
                .
              </p>
            </div>

            <div className="space-y-2 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3.5 dark:border-slate-800 dark:bg-slate-900/50">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Requested Permissions
              </div>
              <div className="space-y-2.5 pt-1">
                {displayScopes.map((sc) => {
                  const info = SCOPE_LABELS[sc] ?? {
                    title: sc,
                    detail: 'Authorized MCP scope',
                    icon: <CheckCircle2 className="h-4 w-4 text-[#7C68EE]" />,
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

            {errorText && (
              <div className="rounded-xl border border-rose-200 bg-rose-50/70 px-3.5 py-2.5 text-xs text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
                {errorText}
              </div>
            )}

            {!authUser ? (
              <div className="space-y-3">
                <p className="text-xs text-slate-600 dark:text-slate-300">
                  Sign in with your Google account so Cortex binds the MCP connection to your saved apps.
                </p>
                <button
                  type="button"
                  disabled={authLoading}
                  onClick={() => void onSignIn()}
                  className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-[#111827] px-4 py-2.5 text-xs font-medium text-white shadow-sm hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE] dark:hover:bg-[#6B56E6]"
                >
                  <LogIn className="h-4 w-4" />
                  <span>{authLoading ? 'Signing in...' : 'Sign in with Google'}</span>
                </button>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2.5 dark:border-slate-700 dark:bg-slate-900">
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
                      <div className="truncate text-[11px] text-slate-400">{authUser.email}</div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void onSignOut()}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    <LogOut className="h-3 w-3" />
                    <span>Switch</span>
                  </button>
                </div>

                <div className="flex flex-col-reverse sm:flex-row gap-2.5">
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={handleDeny}
                    className="inline-flex min-h-[44px] flex-1 items-center justify-center rounded-xl border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    Deny
                  </button>
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => void handleApprove()}
                    className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-[#111827] px-4 py-2 text-xs font-medium text-white shadow-sm hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE] dark:hover:bg-[#6B56E6]"
                  >
                    <span>{submitting ? 'Authorizing...' : 'Allow Access'}</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
