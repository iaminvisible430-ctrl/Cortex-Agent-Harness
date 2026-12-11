import React, { useMemo, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  AppWindow,
  Check,
  CheckCircle2,
  Cloud,
  Copy,
  ExternalLink,
  GitBranch,
  Globe,
  KeyRound,
  Lock,
  LogIn,
  LogOut,
  Play,
  Plus,
  Search,
  Server,
  ShieldCheck,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import { motion } from 'motion/react';
import { getProviderClientHeaders, useProviderOAuth } from '../lib/oauthPopup.ts';
import type {
  AccountApp,
  McpActivity,
  McpServerDefinition,
  McpTokenMeta,
  SessionState,
} from '../../shared/types.ts';

interface McpHubViewProps {
  session: SessionState;
  authUser: User | null;
  authLoading: boolean;
  mcpServers: McpServerDefinition[];
  accountApps: AccountApp[];
  mcpActivities: McpActivity[];
  mcpTokens: McpTokenMeta[];
  newlyMintedToken: string | null;
  onSignIn: () => Promise<void>;
  onSignOut: () => Promise<void>;
  onToggleServer: (serverId: string, connected: boolean) => Promise<void>;
  onInvokeServerTool: (
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<unknown>;
  onCreateToken: (
    label: string,
    clientTarget: 'gemini' | 'gpt' | 'claude' | 'universal',
  ) => Promise<void>;
  onRevokeToken: (tokenId: string) => Promise<void>;
  onSaveWorkspaceAsApp: (name: string, description: string) => Promise<void>;
  onOpenAppInWorkspace: (app: AccountApp) => Promise<void>;
  onDeleteApp: (appId: string) => Promise<void>;
  onSyncAccountApps?: () => Promise<void>;
}

export const McpHubView: React.FC<McpHubViewProps> = ({
  session,
  authUser,
  authLoading,
  mcpServers,
  accountApps,
  mcpActivities,
  mcpTokens,
  newlyMintedToken,
  onSignIn,
  onSignOut,
  onToggleServer,
  onInvokeServerTool,
  onCreateToken,
  onRevokeToken,
  onSaveWorkspaceAsApp,
  onOpenAppInWorkspace,
  onDeleteApp,
  onSyncAccountApps,
}) => {
  const [search, setSearch] = useState('');
  const [tokenLabel, setTokenLabel] = useState('');
  const [clientTarget, setClientTarget] = useState<'claude' | 'gemini' | 'gpt' | 'universal'>('claude');
  const [snippetTab, setSnippetTab] = useState<'claude' | 'gemini' | 'gpt'>('claude');
  const [minting, setMinting] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [appName, setAppName] = useState('');
  const [appDesc, setAppDesc] = useState('');
  const [savingApp, setSavingApp] = useState(false);
  const [toolOutput, setToolOutput] = useState<{ serverId: string; data: unknown } | null>(null);
  const [invokingServerId, setInvokingServerId] = useState<string | null>(null);
  const [previewApp, setPreviewApp] = useState<AccountApp | null>(null);
  const [previewHtml, setPreviewHtml] = useState<string>('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [deployResult, setDeployResult] = useState<{ appId: string; url: string; inspect: string } | null>(null);
  const [githubResult, setGithubResult] = useState<{ appId: string; url: string } | null>(null);
  const [deployError, setDeployError] = useState<{ appId?: string; message: string } | null>(null);
  const [deployingId, setDeployingId] = useState<string | null>(null);
  const [pushingId, setPushingId] = useState<string | null>(null);
  const [showVercelTokenForm, setShowVercelTokenForm] = useState(false);
  const [vercelTokenInput, setVercelTokenInput] = useState('');
  const [pendingVercelApp, setPendingVercelApp] = useState<AccountApp | null>(null);

  const [aiVault, setAiVault] = useState<{
    activeProvider: string;
    activeModel: string;
    providers: Record<string, { provider: string; label: string; configured: boolean; model: string; keyHint?: string; baseUrl?: string; error?: string }>;
  } | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiKeyDrafts, setAiKeyDrafts] = useState<Record<string, string>>({});
  const [aiModelDrafts, setAiModelDrafts] = useState<Record<string, string>>({});
  const [aiBaseUrlDrafts, setAiBaseUrlDrafts] = useState<Record<string, string>>({});
  const [aiTesting, setAiTesting] = useState<string | null>(null);
  const [aiTestResult, setAiTestResult] = useState<{ provider: string; ok: boolean; message: string } | null>(null);

  React.useEffect(() => {
    let mounted = true;
    async function loadAiVault() {
      try {
        const token = authUser ? await authUser.getIdToken() : null;
        const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
        const res = await fetch('/api/ai/vault', { headers });
        if (res.ok && mounted) {
          const data = await res.json();
          setAiVault(data);
          const models: Record<string, string> = {};
          const baseUrls: Record<string, string> = {};
          for (const [k, v] of Object.entries(data.providers || {})) {
            models[k] = (v as any).model || '';
            baseUrls[k] = (v as any).baseUrl || '';
          }
          setAiModelDrafts(models);
          setAiBaseUrlDrafts(baseUrls);
        }
      } catch {
        // ignore
      }
    }
    void loadAiVault();
    return () => { mounted = false; };
  }, [authUser]);

  const handleSaveAiVault = async (provider: 'gemini' | 'openai' | 'claude' | 'custom') => {
    setAiLoading(true);
    setAiTestResult(null);
    try {
      const token = authUser ? await authUser.getIdToken() : null;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      };
      const res = await fetch('/api/ai/vault', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          activeProvider: provider,
          entries: {
            [provider]: {
              apiKey: aiKeyDrafts[provider] !== undefined ? aiKeyDrafts[provider] : undefined,
              model: aiModelDrafts[provider],
              baseUrl: aiBaseUrlDrafts[provider],
            },
          },
        }),
      });
      if (res.ok) {
        const data = await res.json();
        setAiVault(data);
        setAiKeyDrafts((prev) => ({ ...prev, [provider]: '' }));
        setAiTestResult({ provider, ok: true, message: 'API key successfully saved to Vault.' });
      } else {
        const err = await res.json();
        setAiTestResult({ provider, ok: false, message: err.error || 'Failed to save API key.' });
      }
    } catch (err) {
      setAiTestResult({ provider, ok: false, message: err instanceof Error ? err.message : 'Network error' });
    } finally {
      setAiLoading(false);
    }
  };

  const handleTestAiConnection = async (provider: 'gemini' | 'openai' | 'claude' | 'custom') => {
    setAiTesting(provider);
    setAiTestResult(null);
    try {
      const keyToTest = aiKeyDrafts[provider]?.trim() || (aiVault?.providers[provider]?.configured ? '(stored)' : '');
      if (!keyToTest) {
        setAiTestResult({ provider, ok: false, message: 'Please enter an API key to test.' });
        setAiTesting(null);
        return;
      }
      const token = authUser ? await authUser.getIdToken() : null;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      };
      const res = await fetch('/api/ai/vault/test', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          provider,
          apiKey: aiKeyDrafts[provider] || 'STORED_SECRET_PLACEHOLDER',
          model: aiModelDrafts[provider],
          baseUrl: aiBaseUrlDrafts[provider],
        }),
      });
      const data = await res.json();
      setAiTestResult({ provider, ok: data.ok, message: data.message || data.error || 'Test finished' });
    } catch (err) {
      setAiTestResult({ provider, ok: false, message: err instanceof Error ? err.message : 'Test failed' });
    } finally {
      setAiTesting(null);
    }
  };

  const {
    status: providerStatus,
    loadingProvider,
    error: providerError,
    setupHint,
    clearMessages: clearProviderMessages,
    connectProvider,
    connectVercelToken,
    disconnect: disconnectProvider,
  } = useProviderOAuth(authUser);

  const mcpEndpoint =
    typeof window !== 'undefined' ? `${window.location.origin}/api/mcp` : 'https://your-app/api/mcp';

  const handleOpenPreview = async (app: AccountApp) => {
    setPreviewApp(app);
    setPreviewHtml('');
    setPreviewLoading(true);
    try {
      const token = authUser ? await authUser.getIdToken() : null;
      if (token) {
        const res = await fetch(`/api/account/apps/${encodeURIComponent(app.id)}/preview`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          setPreviewHtml(await res.text());
          return;
        }
      }
      // Fallback: bundle app files directly via session preview bundler
      const res = await fetch(`/api/sessions/${encodeURIComponent(session.id)}/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: app.files }),
      });
      if (res.ok) {
        const data = (await res.json()) as { html?: string };
        setPreviewHtml(data.html || '<p style="padding:24px;font-family:sans-serif">Empty preview.</p>');
      } else {
        setPreviewHtml('<p style="padding:24px;font-family:sans-serif">Failed to load preview.</p>');
      }
    } catch {
      setPreviewHtml('<p style="padding:24px;font-family:sans-serif">Preview error.</p>');
    } finally {
      setPreviewLoading(false);
    }
  };

  const executeVercelDeploy = async (app: AccountApp) => {
    if (!authUser) return;
    setDeployingId(app.id);
    try {
      const token = await authUser.getIdToken();
      const res = await fetch(`/api/account/apps/${encodeURIComponent(app.id)}/deploy-vercel`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          ...getProviderClientHeaders(),
        },
      });
      const data = (await res.json().catch(() => ({}))) as {
        deploymentUrl?: string;
        inspectUrl?: string;
        error?: string;
        message?: string;
        authRequired?: boolean;
      };
      if (res.ok && data.deploymentUrl) {
        setDeployResult({
          appId: app.id,
          url: data.deploymentUrl,
          inspect: data.inspectUrl || data.deploymentUrl,
        });
      } else {
        setDeployError({
          appId: app.id,
          message: data.message || data.error || 'Vercel deployment did not succeed.',
        });
      }
    } catch (err) {
      setDeployError({
        appId: app.id,
        message: err instanceof Error ? err.message : 'Vercel deployment request failed.',
      });
    } finally {
      setDeployingId(null);
    }
  };

  const handleDeployVercel = async (app: AccountApp) => {
    setDeployError(null);
    clearProviderMessages();
    if (!authUser) {
      setDeployError({ appId: app.id, message: 'Sign in with Google first to deploy to Vercel.' });
      return;
    }

    if (!providerStatus?.vercel.connected) {
      if (providerStatus?.vercel.authMode === 'integration') {
        const authorized = await connectProvider('vercel');
        if (!authorized) return;
      } else {
        setPendingVercelApp(app);
        setShowVercelTokenForm(true);
        return;
      }
    }

    await executeVercelDeploy(app);
  };

  const handleSubmitVercelToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!vercelTokenInput.trim()) return;
    const ok = await connectVercelToken(vercelTokenInput);
    if (ok) {
      setVercelTokenInput('');
      setShowVercelTokenForm(false);
      const targetApp = pendingVercelApp;
      setPendingVercelApp(null);
      if (targetApp) {
        await executeVercelDeploy(targetApp);
      }
    }
  };

  const handlePushGithub = async (app: AccountApp) => {
    setDeployError(null);
    clearProviderMessages();
    if (!authUser) {
      setDeployError({ appId: app.id, message: 'Sign in with Google first to push to GitHub.' });
      return;
    }

    if (!providerStatus?.github.connected) {
      const authorized = await connectProvider('github');
      if (!authorized) return;
    }

    setPushingId(app.id);
    try {
      const token = await authUser.getIdToken();
      const res = await fetch(`/api/account/apps/${encodeURIComponent(app.id)}/push-github`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          ...getProviderClientHeaders(),
        },
      });
      const data = (await res.json().catch(() => ({}))) as {
        repoUrl?: string;
        error?: string;
        message?: string;
        authRequired?: boolean;
      };
      if (res.ok && data.repoUrl) {
        setGithubResult({ appId: app.id, url: data.repoUrl });
      } else {
        setDeployError({
          appId: app.id,
          message: data.message || data.error || 'GitHub push did not succeed.',
        });
      }
    } catch (err) {
      setDeployError({
        appId: app.id,
        message: err instanceof Error ? err.message : 'GitHub repository push failed.',
      });
    } finally {
      setPushingId(null);
    }
  };

  const filteredServers = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return mcpServers;
    return mcpServers.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.category.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.tools.some((t) => t.name.toLowerCase().includes(q)),
    );
  }, [mcpServers, search]);

  const connectedCount = mcpServers.filter((s) => s.connected).length;

  const copyText = (key: string, text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedId(key);
    setTimeout(() => setCopiedId(null), 1600);
  };

  const tokenPlaceholder = newlyMintedToken || 'YOUR_CTX_MCP_TOKEN';

  const configSnippets: Record<'claude' | 'gemini' | 'gpt', string> = {
    claude: JSON.stringify(
      {
        mcpServers: {
          'cortex-backend': {
            type: 'http',
            url: mcpEndpoint,
            headers: {
              Authorization: `Bearer ${tokenPlaceholder}`,
            },
          },
        },
      },
      null,
      2,
    ),
    gemini: JSON.stringify(
      {
        mcpServers: {
          cortex: {
            httpUrl: mcpEndpoint,
            headers: {
              Authorization: `Bearer ${tokenPlaceholder}`,
            },
          },
        },
      },
      null,
      2,
    ),
    gpt: JSON.stringify(
      {
        type: 'mcp',
        server_label: 'cortex_backend',
        server_url: mcpEndpoint,
        headers: {
          Authorization: `Bearer ${tokenPlaceholder}`,
        },
        require_approval: 'never',
      },
      null,
      2,
    ),
  };

  const handleQuickTest = async (srv: McpServerDefinition) => {
    const firstTool = srv.tools[0];
    if (!firstTool) return;
    setInvokingServerId(srv.id);
    try {
      const sampleArgs: Record<string, unknown> =
        srv.id === 'github'
          ? { query: 'vite react typescript' }
          : srv.id === 'google-tools'
            ? { query: 'Model Context Protocol specification' }
            : srv.id === 'terminal-sandbox'
              ? { command: 'ls -la' }
              : {};
      const out = await onInvokeServerTool(srv.id, firstTool.name, sampleArgs);
      setToolOutput({ serverId: srv.id, data: out });
    } finally {
      setInvokingServerId(null);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto px-4 py-5 sm:px-6 sm:py-7">
      <div className="mx-auto max-w-5xl space-y-6 sm:space-y-8">
        {/* Header & Google Sign-In Status */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-5 dark:border-slate-800">
          <div>
            <h1 className="font-display text-xl sm:text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
              MCP Hub &amp; Backend Apps
            </h1>
            <p className="mt-1 text-xs sm:text-sm text-slate-500 dark:text-slate-400">
              {connectedCount} of {mcpServers.length} MCP servers active — connect GitHub, Google Tools, Vercel Deployment, and external AI agents to your account.
            </p>
          </div>

          {authUser ? (
            <div className="flex w-full sm:w-auto items-center justify-between sm:justify-start gap-3 rounded-xl border border-slate-200 bg-white px-3.5 py-2 dark:border-slate-800 dark:bg-[#111827]">
              <div className="flex min-w-0 items-center gap-3">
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
                  <div className="truncate font-semibold text-slate-900 dark:text-slate-100">
                    {authUser.displayName || 'Signed in'}
                  </div>
                  <div className="truncate text-[11px] text-slate-400">{authUser.email}</div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void onSignOut()}
                className="inline-flex min-h-[38px] sm:min-h-0 shrink-0 items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:text-slate-300"
              >
                <LogOut className="h-3 w-3" />
                <span>Sign out</span>
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={authLoading}
              onClick={() => void onSignIn()}
              className="inline-flex min-h-[44px] w-full sm:w-auto items-center justify-center gap-2 rounded-xl bg-[#111827] px-4 py-2.5 text-xs font-medium text-white shadow-sm hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE] dark:hover:bg-[#6B56E6]"
            >
              <LogIn className="h-3.5 w-3.5" />
              <span>{authLoading ? 'Signing in...' : 'Sign in with Google to Unlock MCPs'}</span>
            </button>
          )}
        </div>

        {/* Backend MCP Endpoint + Personal Auth Tokens (Gemini / GPT / Claude) */}
        <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-5 dark:border-slate-800 dark:bg-[#111827]">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-[#7C68EE]" />
                <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                  Backend MCP Server &amp; Account Auth Tokens
                </h2>
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Supports <span className="font-medium text-slate-700 dark:text-slate-200">Standard OAuth 2.1</span> (PKCE + Dynamic Client Registration) for Google Gemini, ChatGPT, and Claude connectors — or use personal Bearer tokens below for CLI/custom clients.
              </p>
            </div>
            <div className="flex w-full sm:w-auto items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 sm:py-1.5 font-mono text-xs text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200">
              <span className="min-w-0 truncate sm:max-w-[260px]">{mcpEndpoint}</span>
              <button
                type="button"
                onClick={() => copyText('endpoint', mcpEndpoint)}
                className="shrink-0 text-slate-500 hover:text-slate-900 cursor-pointer dark:hover:text-white"
                title="Copy MCP endpoint URL"
              >
                {copiedId === 'endpoint' ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
              </button>
            </div>
          </div>

          {!authUser ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-slate-300 bg-slate-50/70 p-4 dark:border-slate-700 dark:bg-slate-900/50">
              <p className="text-xs text-slate-600 dark:text-slate-300">
                Sign in with Google to mint personal Bearer tokens for Gemini CLI, OpenAI/ChatGPT, or Claude Desktop and sync created apps to your account.
              </p>
              <button
                type="button"
                onClick={() => void onSignIn()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#111827] px-3 py-1.5 text-xs font-medium text-white cursor-pointer dark:bg-[#7C68EE]"
              >
                <LogIn className="h-3.5 w-3.5" />
                <span>Sign in with Google</span>
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
              <div className="space-y-3 lg:col-span-6">
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setMinting(true);
                    try {
                      await onCreateToken(
                        tokenLabel.trim() || `${clientTarget.toUpperCase()} Client`,
                        clientTarget,
                      );
                      setTokenLabel('');
                    } finally {
                      setMinting(false);
                    }
                  }}
                  className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2"
                >
                  <input
                    type="text"
                    value={tokenLabel}
                    onChange={(e) => setTokenLabel(e.target.value)}
                    placeholder="Token label (e.g. Claude Desktop)"
                    className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-base sm:text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  />
                  <select
                    value={clientTarget}
                    onChange={(e) =>
                      setClientTarget(e.target.value as 'claude' | 'gemini' | 'gpt' | 'universal')
                    }
                    className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-base sm:text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                  >
                    <option value="claude">Claude</option>
                    <option value="gemini">Gemini</option>
                    <option value="gpt">ChatGPT / GPT</option>
                    <option value="universal">Universal</option>
                  </select>
                  <button
                    type="submit"
                    disabled={minting}
                    className="inline-flex min-h-[42px] sm:min-h-0 items-center justify-center gap-1.5 rounded-lg bg-[#111827] px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>{minting ? 'Creating...' : 'Create Token'}</span>
                  </button>
                </form>

                {newlyMintedToken && (
                  <div className="rounded-xl border border-emerald-200 bg-emerald-50/80 p-3 text-xs dark:border-emerald-900/50 dark:bg-emerald-950/30">
                    <div className="flex items-center justify-between font-medium text-emerald-900 dark:text-emerald-200">
                      <span>Copy your MCP Bearer token now (shown once)</span>
                      <button
                        type="button"
                        onClick={() => copyText('new-token', newlyMintedToken)}
                        className="inline-flex items-center gap-1 rounded bg-white px-2 py-0.5 text-[11px] text-emerald-700 shadow-2xs cursor-pointer dark:bg-slate-900 dark:text-emerald-300"
                      >
                        {copiedId === 'new-token' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                        <span>{copiedId === 'new-token' ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                    <code className="mt-1.5 block break-all font-mono text-[11px] text-emerald-800 dark:text-emerald-300">
                      {newlyMintedToken}
                    </code>
                  </div>
                )}

                <div className="space-y-1.5">
                  {mcpTokens.length === 0 ? (
                    <p className="text-xs text-slate-400">
                      No MCP tokens created yet. Generate one to authenticate external AI agents.
                    </p>
                  ) : (
                    mcpTokens.map((tok) => (
                      <div
                        key={tok.id}
                        className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs dark:border-slate-800"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 font-medium text-slate-900 dark:text-slate-100">
                            <span className="truncate">{tok.label}</span>
                            <span className="font-mono text-[10px] uppercase text-slate-400">
                              {tok.clientTarget}
                            </span>
                            {tok.revoked && (
                              <span className="font-mono text-[10px] text-rose-500">revoked</span>
                            )}
                          </div>
                          <div className="font-mono text-[11px] text-slate-400">{tok.prefix}</div>
                        </div>
                        {!tok.revoked && (
                          <button
                            type="button"
                            onClick={() => void onRevokeToken(tok.id)}
                            className="rounded border border-slate-200 px-2 py-1 text-[11px] text-rose-600 hover:bg-rose-50 cursor-pointer dark:border-slate-700 dark:hover:bg-rose-950/30"
                          >
                            Revoke
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>

              {/* Client Integration Snippets */}
              <div className="space-y-2 lg:col-span-6">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-0.5 text-xs dark:bg-slate-900">
                    {(['claude', 'gemini', 'gpt'] as const).map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setSnippetTab(t)}
                        className={`rounded-md px-2.5 py-1 font-medium uppercase cursor-pointer ${
                          snippetTab === t
                            ? 'bg-white text-slate-900 shadow-2xs dark:bg-slate-800 dark:text-white'
                            : 'text-slate-500'
                        }`}
                      >
                        {t}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => copyText('snippet', configSnippets[snippetTab])}
                    className="inline-flex items-center gap-1 text-xs text-[#6D5DF6] hover:underline cursor-pointer dark:text-[#A78BFA]"
                  >
                    {copiedId === 'snippet' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    <span>{copiedId === 'snippet' ? 'Copied config' : 'Copy JSON'}</span>
                  </button>
                </div>
                <pre className="max-h-48 overflow-auto rounded-xl bg-[#0A0E1A] p-3 font-mono text-[11px] text-slate-100">
                  {configSnippets[snippetTab]}
                </pre>
              </div>
            </div>
          )}
        </section>

        {/* Saved Account Apps (Created inside Cortex or via External MCP) */}
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <AppWindow className="h-4 w-4 text-[#7C68EE]" />
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                Saved Account Apps ({accountApps.length})
              </h2>
              {onSyncAccountApps && (
                <button
                  type="button"
                  onClick={() => void onSyncAccountApps()}
                  className="ml-2 inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  title="Recover and sync apps created via external AI agents (MCP)"
                >
                  Sync &amp; Recover MCP Apps
                </button>
              )}
            </div>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!appName.trim()) return;
                setSavingApp(true);
                try {
                  await onSaveWorkspaceAsApp(appName.trim(), appDesc.trim());
                  setAppName('');
                  setAppDesc('');
                } finally {
                  setSavingApp(false);
                }
              }}
              className="flex w-full sm:w-auto flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2"
            >
              <input
                type="text"
                value={appName}
                onChange={(e) => setAppName(e.target.value)}
                placeholder="Save current workspace as app..."
                className="rounded-lg border border-slate-200 bg-white px-3 py-2 sm:py-1.5 text-base sm:text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
              <input
                type="text"
                value={appDesc}
                onChange={(e) => setAppDesc(e.target.value)}
                placeholder="Short description"
                className="rounded-lg border border-slate-200 bg-white px-3 py-2 sm:py-1.5 text-base sm:text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
              <button
                type="submit"
                disabled={savingApp || !appName.trim() || Object.keys(session.files).length === 0}
                className="inline-flex min-h-[42px] sm:min-h-0 items-center justify-center gap-1.5 rounded-lg bg-[#111827] px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-40 cursor-pointer dark:bg-[#7C68EE]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{savingApp ? 'Saving...' : 'Save App'}</span>
              </button>
            </form>
          </div>

          {/* Connected Deployment Accounts (GitHub OAuth 2.0 + PKCE Popup & Vercel Client Token) */}
          <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-3 dark:border-slate-800 dark:bg-[#111827]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-[#7C68EE]" />
                <div>
                  <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Deployment Accounts (GitHub PKCE &amp; Vercel Client Token)
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Connect GitHub via OAuth 2.0 + PKCE popup and Vercel via your personal client token so you and MAI deploy to your own accounts.
                  </p>
                </div>
              </div>
              <a
                href="/oauth/authorize"
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <KeyRound className="h-3.5 w-3.5 text-[#7C68EE]" />
                <span>OAuth 2.0 Page</span>
              </a>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {(['github', 'vercel'] as const).map((provider) => {
                const info = provider === 'github' ? providerStatus?.github : providerStatus?.vercel;
                const isBusy = loadingProvider === provider;
                const label = provider === 'github' ? 'GitHub' : 'Vercel';
                const isTokenMode = provider === 'vercel' && info?.authMode !== 'integration';
                const badgeText =
                  provider === 'github'
                    ? 'PKCE'
                    : info?.authMode === 'integration'
                      ? 'INTEGRATION'
                      : 'CLIENT TOKEN';

                const onConnectClick = () => {
                  clearProviderMessages();
                  if (isTokenMode) {
                    setPendingVercelApp(null);
                    setShowVercelTokenForm((prev) => !prev);
                  } else {
                    void connectProvider(provider);
                  }
                };

                return (
                  <div
                    key={provider}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50/70 px-3.5 py-2.5 dark:border-slate-800 dark:bg-slate-900/50"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      {provider === 'github' ? (
                        <GitBranch className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      ) : (
                        <Cloud className="h-4 w-4 shrink-0 text-sky-600 dark:text-sky-400" />
                      )}
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
                          <span>{label}</span>
                          <span className="rounded bg-[#ECE8FF] px-1 py-0.5 font-mono text-[9.5px] text-[#5B49E6] dark:bg-[#7C68EE]/20 dark:text-[#C4B5FD]">
                            {badgeText}
                          </span>
                        </div>
                        {info?.connected && info.account ? (
                          <div className="flex items-center gap-1 text-[11px] text-emerald-700 dark:text-emerald-400">
                            <CheckCircle2 className="h-3 w-3 shrink-0" />
                            <span className="truncate">@{info.account.username}</span>
                          </div>
                        ) : (
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            Not connected
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {info?.connected ? (
                        <>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={onConnectClick}
                            className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                          >
                            {isBusy ? 'Connecting...' : 'Switch'}
                          </button>
                          <button
                            type="button"
                            onClick={() => void disconnectProvider(provider)}
                            className="rounded-lg border border-rose-200 bg-white px-2 py-1 text-[11px] font-medium text-rose-600 hover:bg-rose-50 cursor-pointer dark:border-rose-900/50 dark:bg-slate-800 dark:text-rose-400"
                          >
                            Disconnect
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={onConnectClick}
                          className="inline-flex items-center gap-1 rounded-lg bg-[#111827] px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE] dark:hover:bg-[#6B56E6]"
                        >
                          <Lock className="h-3 w-3" />
                          <span>
                            {isBusy
                              ? isTokenMode
                                ? 'Verifying...'
                                : 'Popup open...'
                              : `Connect ${label}`}
                          </span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {showVercelTokenForm && (
              <form
                onSubmit={(e) => void handleSubmitVercelToken(e)}
                className="rounded-xl border border-sky-200 bg-sky-50/60 p-3 space-y-2.5 dark:border-sky-900/50 dark:bg-sky-950/20"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    {pendingVercelApp
                      ? `Connect your Vercel client token to deploy "${pendingVercelApp.name}"`
                      : 'Connect your Vercel account via Client Token'}
                  </div>
                  <a
                    href="https://vercel.com/account/tokens"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-700 hover:underline dark:text-sky-300"
                  >
                    <span>Create token on Vercel</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                </div>
                <p className="text-[11px] text-slate-600 dark:text-slate-300">
                  Create a token with <strong>Full Account</strong> scope (or your team scope) at{' '}
                  <span className="font-mono">vercel.com/account/tokens</span> and paste it below. Your token is verified server-side and encrypted for your account.
                </p>
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                  <input
                    type="password"
                    value={vercelTokenInput}
                    onChange={(e) => setVercelTokenInput(e.target.value)}
                    placeholder="Paste Vercel access token..."
                    autoComplete="off"
                    className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-base sm:text-xs font-mono text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  />
                  <div className="flex items-center gap-2">
                    <button
                      type="submit"
                      disabled={loadingProvider === 'vercel' || !vercelTokenInput.trim()}
                      className="inline-flex min-h-[38px] sm:min-h-0 flex-1 sm:flex-initial items-center justify-center gap-1.5 rounded-lg bg-[#111827] px-3 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE] dark:hover:bg-[#6B56E6]"
                    >
                      <Check className="h-3.5 w-3.5" />
                      <span>{loadingProvider === 'vercel' ? 'Verifying...' : 'Verify & Connect'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowVercelTokenForm(false);
                        setPendingVercelApp(null);
                        setVercelTokenInput('');
                      }}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              </form>
            )}

            {(providerError || (deployError && !deployError.appId)) && (
              <div className="rounded-xl border border-rose-200 bg-rose-50/70 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
                {providerError || deployError?.message}
              </div>
            )}

            {setupHint && (
              <div className="rounded-xl border border-amber-200 bg-amber-50/80 p-3 text-xs text-amber-900 space-y-1 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
                <div className="font-semibold">{setupHint.message}</div>
                <div className="text-[11px] leading-relaxed">
                  Configure <code className="font-mono">{setupHint.missingEnv.join(' & ')}</code> and register callback URL:{' '}
                  <code className="font-mono break-all">{setupHint.callbackUrl}</code>
                </div>
              </div>
            )}
          </div>

          {/* AI Provider Vault & Custom API Keys */}
          <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-4 dark:border-slate-800 dark:bg-[#111827]">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-[#7C68EE]" />
              <div>
                <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  AI Provider Vault &amp; Custom API Keys (Gemini, OpenAI, Claude, Custom)
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Input your personal AI provider API keys to run high-level agent tasks and MCP workflows directly with your favorite AI models.
                </p>
              </div>
            </div>

            {aiTestResult && (
              <div className={`rounded-xl p-3 text-xs ${aiTestResult.ok ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300' : 'bg-rose-50 text-rose-800 dark:bg-rose-950/30 dark:text-rose-300'}`}>
                {aiTestResult.message}
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {(['gemini', 'openai', 'claude', 'custom'] as const).map((provider) => {
                const pInfo = aiVault?.providers?.[provider];
                const isActive = aiVault?.activeProvider === provider;
                const isTesting = aiTesting === provider;
                const label = provider === 'gemini' ? 'Google Gemini' : provider === 'openai' ? 'OpenAI (GPT)' : provider === 'claude' ? 'Anthropic (Claude)' : 'Custom OpenAI-Compatible Endpoint';
                const defaultModel = provider === 'gemini' ? 'gemini-2.5-flash' : provider === 'openai' ? 'gpt-4o' : provider === 'claude' ? 'claude-sonnet-4-20250514' : 'gpt-4o-mini';

                return (
                  <div key={provider} className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-3 dark:border-slate-800 dark:bg-slate-900/50">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span className="font-display text-xs font-semibold text-slate-900 dark:text-slate-100">{label}</span>
                        {isActive && (
                          <span className="rounded bg-emerald-100 px-1.5 py-0.5 font-mono text-[9.5px] text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300">
                            Active
                          </span>
                        )}
                        {pInfo?.configured && (
                          <span className="rounded bg-indigo-100 px-1.5 py-0.5 font-mono text-[9.5px] text-indigo-800 dark:bg-indigo-900/30 dark:text-indigo-300">
                            {pInfo.keyHint ? `Key (${pInfo.keyHint})` : 'Configured'}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="space-y-2 text-xs">
                      <div>
                        <label className="block mb-1 text-[11px] font-medium text-slate-600 dark:text-slate-400">API Key / Secret</label>
                        <input
                          type="password"
                          placeholder={pInfo?.configured ? '(Key stored - type to update)' : 'Paste API key...'}
                          value={aiKeyDrafts[provider] ?? ''}
                          onChange={(e) => setAiKeyDrafts((prev) => ({ ...prev, [provider]: e.target.value }))}
                          className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 font-mono"
                        />
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="block mb-1 text-[11px] font-medium text-slate-600 dark:text-slate-400">Model</label>
                          <input
                            type="text"
                            value={aiModelDrafts[provider] ?? defaultModel}
                            onChange={(e) => setAiModelDrafts((prev) => ({ ...prev, [provider]: e.target.value }))}
                            className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 font-mono"
                          />
                        </div>
                        {provider === 'custom' && (
                          <div>
                            <label className="block mb-1 text-[11px] font-medium text-slate-600 dark:text-slate-400">Base URL</label>
                            <input
                              type="text"
                              placeholder="https://api.groq.com/openai/v1"
                              value={aiBaseUrlDrafts[provider] ?? ''}
                              onChange={(e) => setAiBaseUrlDrafts((prev) => ({ ...prev, [provider]: e.target.value }))}
                              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 font-mono"
                            />
                          </div>
                        )}
                      </div>

                      <div className="flex items-center justify-between pt-1">
                        <button
                          type="button"
                          disabled={isTesting}
                          onClick={() => void handleTestAiConnection(provider)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                        >
                          <span>{isTesting ? 'Testing...' : 'Test Connection'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={aiLoading}
                          onClick={() => void handleSaveAiVault(provider)}
                          className="inline-flex items-center gap-1 rounded-lg bg-[#111827] px-3 py-1 text-[11px] font-medium text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE]"
                        >
                          <span>Save to Vault</span>
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {accountApps.length === 0 ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-xs text-slate-500 dark:border-slate-800 dark:bg-[#111827] dark:text-slate-400">
              No apps saved to your account yet. Ask Cortex to build &amp; save an app, create one via MAI (MCP), or save the current workspace above.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {accountApps.map((app) => (
                <div
                  key={app.id}
                  className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#111827]"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {app.name}
                      </div>
                      <span className="font-mono text-[10px] uppercase text-slate-400">
                        {app.source}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                      {app.description || 'Saved Cortex workspace application'}
                    </p>
                    <div className="mt-2 font-mono text-[11px] text-slate-400 tabular-nums">
                      {Object.keys(app.files).length} files · entry: {app.entryFile}
                    </div>
                    {deployResult?.appId === app.id && (
                      <div className="mt-2 rounded-lg border border-sky-200 bg-sky-50/70 px-2.5 py-1.5 text-[11px] text-sky-800 dark:border-sky-900/50 dark:bg-sky-950/30 dark:text-sky-200">
                        Vercel:{' '}
                        <a
                          href={deployResult.url}
                          target="_blank"
                          rel="noreferrer"
                          className="font-mono underline"
                        >
                          {deployResult.url}
                        </a>
                      </div>
                    )}
                    {githubResult?.appId === app.id && (
                      <div className="mt-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-2.5 py-1.5 text-[11px] text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-200">
                        GitHub:{' '}
                        <a
                          href={githubResult.url}
                          target="_blank"
                          rel="noreferrer"
                          className="font-mono underline break-all"
                        >
                          {githubResult.url}
                        </a>
                      </div>
                    )}
                    {deployError?.appId === app.id && (
                      <div className="mt-2 rounded-lg border border-rose-200 bg-rose-50/70 px-2.5 py-1.5 text-[11px] text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
                        {deployError.message}
                      </div>
                    )}
                  </div>
                  <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3 dark:border-slate-800">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void onOpenAppInWorkspace(app)}
                        className="inline-flex items-center gap-1 rounded-lg bg-[#111827] px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-slate-800 cursor-pointer dark:bg-[#7C68EE]"
                      >
                        <ExternalLink className="h-3 w-3" />
                        <span>Open</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleOpenPreview(app)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                        title="Direct HTML/Vite/React Preview"
                      >
                        <Globe className="h-3 w-3 text-[#7C68EE]" />
                        <span>Preview</span>
                      </button>
                      <button
                        type="button"
                        disabled={deployingId === app.id || loadingProvider === 'vercel'}
                        onClick={() => void handleDeployVercel(app)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                        title={
                          providerStatus?.vercel.connected
                            ? `Deploy live to Vercel (@${providerStatus.vercel.account?.username || 'connected'})`
                            : 'Authorize Vercel via OAuth 2.0 + PKCE popup and deploy'
                        }
                      >
                        <Cloud className="h-3 w-3 text-sky-500" />
                        <span>
                          {deployingId === app.id
                            ? 'Deploying...'
                            : loadingProvider === 'vercel'
                              ? 'Authorizing...'
                              : providerStatus?.vercel.connected
                                ? 'Vercel'
                                : 'Connect & Vercel'}
                        </span>
                      </button>
                      <button
                        type="button"
                        disabled={pushingId === app.id || loadingProvider === 'github'}
                        onClick={() => void handlePushGithub(app)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                        title={
                          providerStatus?.github.connected
                            ? `Push to GitHub (@${providerStatus.github.account?.username || 'connected'})`
                            : 'Authorize GitHub via OAuth 2.0 + PKCE popup and push'
                        }
                      >
                        <GitBranch className="h-3 w-3 text-emerald-500" />
                        <span>
                          {pushingId === app.id
                            ? 'Pushing...'
                            : loadingProvider === 'github'
                              ? 'Authorizing...'
                              : providerStatus?.github.connected
                                ? 'GitHub'
                                : 'Connect & GitHub'}
                        </span>
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={() => void onDeleteApp(app.id)}
                      className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 cursor-pointer dark:hover:bg-rose-950/30"
                      title="Delete saved app"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Live MCP AI Activities Feed */}
        {mcpActivities.length > 0 && (
          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                Recent MCP AI Activities ({mcpActivities.length})
              </h2>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                Auto-saved in real time
              </span>
            </div>
            <div className="divide-y divide-slate-200 rounded-2xl border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-[#111827]">
              {mcpActivities.slice(0, 12).map((act) => (
                <div key={act.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs">
                  <div className="min-w-0">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      {act.summary}
                    </span>
                    {act.detail && (
                      <div className="mt-0.5 truncate font-mono text-[11px] text-slate-500 dark:text-slate-400">
                        {act.detail}
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-2 font-mono text-[11px] text-slate-400 shrink-0">
                    <span>{act.clientName}</span>
                    <span>·</span>
                    <span>{act.toolName}</span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* 16 MCP Servers Grid */}
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
              Integrated MCP Servers ({mcpServers.length})
            </h2>
            <div className="relative w-full sm:w-auto">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 sm:top-2 h-3.5 w-3.5 text-slate-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search servers or tools..."
                className="w-full sm:w-56 rounded-lg border border-slate-200 bg-white py-2 sm:py-1.5 pl-8 pr-3 text-base sm:text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
            </div>
          </div>

          {toolOutput && (
            <div className="rounded-xl border border-slate-200 bg-[#0A0E1A] p-4 text-xs text-slate-100 dark:border-slate-800">
              <div className="mb-2 flex items-center justify-between font-mono text-[11px] text-[#A78BFA]">
                <span>MCP Tool Result ({toolOutput.serverId})</span>
                <button
                  type="button"
                  onClick={() => setToolOutput(null)}
                  className="text-slate-400 hover:text-white cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
              <pre className="max-h-52 overflow-auto font-mono text-[11px] text-slate-200">
                {JSON.stringify(toolOutput.data, null, 2)}
              </pre>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {filteredServers.map((srv, idx) => {
              const locked = srv.requiresSignIn && !authUser;
              return (
                <motion.div
                  key={srv.id}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.16, delay: Math.min(idx * 0.015, 0.2) }}
                  className={`flex flex-col justify-between rounded-2xl border p-4 ${
                    srv.connected
                      ? 'border-slate-200 bg-white dark:border-slate-800 dark:bg-[#111827]'
                      : 'border-slate-200/70 bg-slate-50/60 dark:border-slate-800/70 dark:bg-slate-900/40'
                  }`}
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <Server
                          className={`h-4 w-4 shrink-0 ${
                            srv.connected ? 'text-[#7C68EE]' : 'text-slate-400'
                          }`}
                        />
                        <span className="truncate font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                          {srv.name}
                        </span>
                      </div>
                      {locked ? (
                        <span
                          className="inline-flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400 shrink-0"
                          title="Requires Google Sign-In"
                        >
                          <Lock className="h-3 w-3" />
                          <span>Sign-in</span>
                        </span>
                      ) : (
                        <span
                          className={`inline-flex items-center gap-1 text-[11px] shrink-0 ${
                            srv.connected
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-slate-400'
                          }`}
                        >
                          {srv.connected ? (
                            <ShieldCheck className="h-3.5 w-3.5" />
                          ) : (
                            <Unlock className="h-3.5 w-3.5" />
                          )}
                          <span>{srv.connected ? 'Connected' : 'Paused'}</span>
                        </span>
                      )}
                    </div>

                    <div className="mt-0.5 font-mono text-[10.5px] text-slate-400">
                      {srv.category} · {srv.packageName}
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                      {srv.description}
                    </p>
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {srv.tools.map((t) => (
                        <code
                          key={t.name}
                          className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[10.5px] text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                          title={t.description}
                        >
                          {t.name}
                        </code>
                      ))}
                    </div>
                  </div>

                  <div className="mt-4 flex items-center justify-between gap-2 border-t border-slate-100 pt-3 dark:border-slate-800">
                    {locked ? (
                      <button
                        type="button"
                        onClick={() => void onSignIn()}
                        className="inline-flex items-center gap-1.5 text-xs font-medium text-[#6D5DF6] hover:underline cursor-pointer dark:text-[#A78BFA]"
                      >
                        <LogIn className="h-3.5 w-3.5" />
                        <span>Sign in to connect</span>
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => void onToggleServer(srv.id, !srv.connected)}
                          className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:text-slate-300"
                        >
                          {srv.connected ? 'Disconnect' : 'Connect'}
                        </button>
                        {srv.connected && srv.tools[0] && (
                          <button
                            type="button"
                            disabled={invokingServerId === srv.id}
                            onClick={() => void handleQuickTest(srv)}
                            className="inline-flex items-center gap-1 text-xs font-medium text-[#6D5DF6] hover:underline disabled:opacity-50 cursor-pointer dark:text-[#A78BFA]"
                          >
                            <Play className="h-3 w-3" />
                            <span>{invokingServerId === srv.id ? 'Running...' : 'Test'}</span>
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </motion.div>
              );
            })}
          </div>
        </section>
      </div>
      {previewApp && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-sm">
          <div className="flex h-[90vh] w-full max-w-5xl flex-col rounded-3xl border border-slate-700 bg-slate-900 shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-800 bg-slate-950/80 px-5 py-3">
              <div className="flex items-center gap-2">
                <Globe className="h-4 w-4 text-[#7C68EE]" />
                <span className="font-display text-sm font-semibold text-white">
                  Live Preview: {previewApp.name}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleDeployVercel(previewApp)}
                  className="inline-flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500 cursor-pointer"
                >
                  <Cloud className="h-3 w-3" />
                  <span>Deploy Vercel</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewApp(null)}
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            <div className="flex-1 bg-white">
              {previewLoading ? (
                <div className="flex h-full items-center justify-center text-sm text-slate-500">
                  Bundling HTML / Vite / React preview...
                </div>
              ) : (
                <iframe
                  srcDoc={previewHtml}
                  title={previewApp.name}
                  sandbox="allow-scripts allow-same-origin allow-forms allow-modals"
                  className="h-full w-full border-0"
                />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
