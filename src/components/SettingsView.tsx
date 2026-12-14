import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Check,
  Code2,
  Copy,
  Database,
  ExternalLink,
  Eye,
  FileCode2,
  HardDrive,
  Image as ImageIcon,
  KeyRound,
  Layers,
  Paintbrush,
  Plus,
  RefreshCw,
  Save,
  Server,
  Shield,
  Sliders,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  AdminStorageMode,
  AgentPresetId,
  ConsentDesignMode,
  ConsentThemeMode,
  CortexUserSettings,
  CustomConsentPage,
  CustomConsentPageInput,
  PermissionPreset,
  PresetDefinition,
} from '../../shared/types.ts';
import { AdminStorageConsole } from './AdminStorageConsole.tsx';

type SettingsSectionId = 'general' | 'mcp_builder' | 'pkce_consent' | 'console_657';

interface SettingsViewProps {
  authUser: User | null;
  authReady: boolean;
  authLoading: boolean;
  darkMode: boolean;
  userName: string;
  presets: PresetDefinition[];
  userSettings: CortexUserSettings;
  backendStorageMode: AdminStorageMode;
  accountAppsCount: number;
  onUpdateUserSettings: (patch: Partial<CortexUserSettings>) => void;
  onUpdateUserName: (name: string) => void;
  onToggleDarkMode: () => void;
  onSyncAccountApps: () => Promise<void>;
  onSignIn: () => Promise<void>;
  onSignOut: () => Promise<void>;
}

const DEFAULT_CUSTOM_HTML_STARTER = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1.0" />
  <style>
    * { box-sizing: border-box; font-family: Inter, system-ui, sans-serif; }
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #0B0F17; color: #F8FAFC; padding: 16px; }
    .card { width: 100%; max-width: 440px; border: 1px solid #272E42; border-radius: 16px; background: #111827; padding: 24px; }
    .brand { display: flex; align-items: center; gap: 12px; margin-bottom: 12px; }
    .brand img { width: 42px; height: 42px; border-radius: 10px; object-fit: cover; }
    h1 { font-size: 18px; margin: 0; }
    .tagline { font-size: 12px; color: #94A3B8; margin-top: 2px; }
    .desc { font-size: 13px; color: #CBD5E1; line-height: 1.5; margin: 12px 0; }
    .meta { font-size: 12px; background: #0F172A; border: 1px solid #1E293B; border-radius: 10px; padding: 10px 12px; margin-bottom: 14px; }
    .conditions { font-size: 12px; color: #CBD5E1; padding-left: 18px; margin: 8px 0 16px; }
    .actions { display: flex; gap: 10px; }
    button { flex: 1; padding: 10px 14px; border-radius: 10px; border: 0; font-weight: 600; font-size: 13px; cursor: pointer; }
    .approve { background: {{ACCENT_COLOR}}; color: #fff; }
    .deny { background: #1E293B; color: #E2E8F0; border: 1px solid #334155; }
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">
      {{LOGO_IMG}}
      <div>
        <h1>{{APP_NAME}}</h1>
        <div class="tagline">{{TAGLINE}}</div>
      </div>
    </div>
    <p class="desc">{{APP_DESCRIPTION}}</p>
    <div class="meta">
      <div><strong>User:</strong> {{USER_NAME}} ({{USER_EMAIL}})</div>
      <div><strong>Redirect:</strong> {{REDIRECT_HOST}}</div>
      <div><strong>Scopes:</strong> {{SCOPES}}</div>
    </div>
    {{CONDITIONS_HTML}}
    <div class="actions">
      <button class="deny" onclick="window.parent.postMessage({ type: 'cortex-oauth-deny', consentId: '{{CONSENT_ID}}' }, '*')">{{DENY_LABEL}}</button>
      <button class="approve" onclick="window.parent.postMessage({ type: 'cortex-oauth-approve', consentId: '{{CONSENT_ID}}' }, '*')">{{APPROVE_LABEL}}</button>
    </div>
  </div>
</body>
</html>`;

const PLACEHOLDER_TOKENS = [
  '{{APP_NAME}}',
  '{{TAGLINE}}',
  '{{APP_DESCRIPTION}}',
  '{{LOGO_URL}}',
  '{{LOGO_IMG}}',
  '{{ACCENT_COLOR}}',
  '{{REDIRECT_HOST}}',
  '{{SCOPES}}',
  '{{CONDITIONS_HTML}}',
  '{{USER_EMAIL}}',
  '{{USER_NAME}}',
  '{{CONSENT_ID}}',
  '{{APPROVE_LABEL}}',
  '{{DENY_LABEL}}',
];

function escapeHtmlSnippet(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function createBlankConsentDraft(): CustomConsentPageInput & { id?: string } {
  return {
    name: '',
    tagline: 'Authorized MCP Server Connection',
    description: 'Grant this MCP client scoped PKCE OAuth 2.1 access powered by Cortex & Firebase Auth.',
    logoUrl: '',
    accentColor: '#7C68EE',
    themeMode: 'indigo',
    scopes: ['mcp:tools', 'apps:read', 'apps:write'],
    conditions: [
      'Requests are authenticated with OAuth 2.1 PKCE (S256)',
      'You can revoke tokens at any time from MCP Hub',
    ],
    requireConditionsCheck: false,
    redirectUris: [],
    approveLabel: 'Authorize MCP Client',
    denyLabel: 'Deny Access',
    termsUrl: '',
    privacyUrl: '',
    footerNote: 'Secured by Cortex PKCE OAuth 2.1 & Firebase Auth',
    designMode: 'visual',
    customHtml: '',
  };
}

async function resizeImageFileToDataUrl(file: File): Promise<string> {
  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.readAsDataURL(file);
  });

  if (rawDataUrl.length <= 90_000) {
    return rawDataUrl;
  }

  return await new Promise<string>((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 256;
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const w = Math.max(32, Math.round(img.width * scale));
      const h = Math.max(32, Math.round(img.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('Canvas context unavailable'));
        return;
      }
      ctx.drawImage(img, 0, 0, w, h);
      let out = canvas.toDataURL('image/webp', 0.82);
      if (out.length > 90_000) {
        out = canvas.toDataURL('image/jpeg', 0.72);
      }
      resolve(out);
    };
    img.onerror = () => reject(new Error('Invalid image file'));
    img.src = rawDataUrl;
  });
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  authUser,
  authReady,
  authLoading,
  darkMode,
  userName,
  presets,
  userSettings,
  backendStorageMode,
  accountAppsCount,
  onUpdateUserSettings,
  onUpdateUserName,
  onToggleDarkMode,
  onSyncAccountApps,
  onSignIn,
  onSignOut,
}) => {
  const [section, setSection] = useState<SettingsSectionId>('general');
  const [nameInput, setNameInput] = useState(userName);
  const [syncingApps, setSyncingApps] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [generalBanner, setGeneralBanner] = useState<string | null>(null);

  // PKCE Consent Pages state
  const [consentPages, setConsentPages] = useState<CustomConsentPage[]>([]);
  const [selectedConsentId, setSelectedConsentId] = useState<string | null>(null);
  const [draft, setDraft] = useState<CustomConsentPageInput & { id?: string }>(() =>
    createBlankConsentDraft(),
  );
  const [scopesText, setScopesText] = useState('mcp:tools, apps:read, apps:write');
  const [conditionsText, setConditionsText] = useState(
    'Requests are authenticated with OAuth 2.1 PKCE (S256)\nYou can revoke tokens at any time from MCP Hub',
  );
  const [redirectUrisText, setRedirectUrisText] = useState('');
  const [consentLoading, setConsentLoading] = useState(false);
  const [consentSaving, setConsentSaving] = useState(false);
  const [consentNotice, setConsentNotice] = useState<string | null>(null);
  const [consentError, setConsentError] = useState<string | null>(null);
  const [sdkGuideSnippet, setSdkGuideSnippet] = useState<string>('');
  const [signingSecretReady, setSigningSecretReady] = useState<boolean | null>(null);

  useEffect(() => {
    setNameInput(userName);
  }, [userName]);

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://cortex-agent-harness.vercel.app';

  const copyText = (key: string, text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1800);
  };

  const applyPageToEditor = useCallback((page: CustomConsentPage) => {
    setSelectedConsentId(page.id);
    setDraft({
      id: page.id,
      name: page.name,
      tagline: page.tagline,
      description: page.description,
      logoUrl: page.logoUrl ?? '',
      accentColor: page.accentColor || '#7C68EE',
      themeMode: page.themeMode || 'indigo',
      scopes: page.scopes ?? ['mcp:tools'],
      conditions: page.conditions ?? [],
      requireConditionsCheck: Boolean(page.requireConditionsCheck),
      redirectUris: page.redirectUris ?? [],
      approveLabel: page.approveLabel || 'Authorize MCP Client',
      denyLabel: page.denyLabel || 'Deny Access',
      termsUrl: page.termsUrl ?? '',
      privacyUrl: page.privacyUrl ?? '',
      footerNote: page.footerNote ?? '',
      designMode: page.designMode || 'visual',
      customHtml: page.customHtml ?? '',
    });
    setScopesText((page.scopes ?? ['mcp:tools']).join(', '));
    setConditionsText((page.conditions ?? []).join('\n'));
    setRedirectUrisText((page.redirectUris ?? []).join('\n'));
  }, []);

  const loadConsentPages = useCallback(async () => {
    if (!authUser) return;
    setConsentLoading(true);
    setConsentError(null);
    try {
      const idToken = await authUser.getIdToken();
      const res = await fetch('/api/consent-pages', {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (!res.ok) {
        throw new Error(`Failed to load consent pages (${res.status})`);
      }
      const data = (await res.json()) as {
        pages?: CustomConsentPage[];
        signingSecretReady?: boolean;
      };
      const pages = Array.isArray(data.pages) ? data.pages : [];
      if (typeof data.signingSecretReady === 'boolean') {
        setSigningSecretReady(data.signingSecretReady);
      }
      setConsentPages(pages);
      if (pages.length > 0 && !selectedConsentId) {
        applyPageToEditor(pages[0]);
      }
    } catch (err) {
      setConsentError(err instanceof Error ? err.message : 'Failed to load consent pages');
    } finally {
      setConsentLoading(false);
    }
  }, [applyPageToEditor, authUser, selectedConsentId]);

  useEffect(() => {
    if (authUser) {
      void loadConsentPages();
    }
  }, [authUser, loadConsentPages]);

  const fetchSdkGuideForPage = useCallback(
    async (consentId: string) => {
      if (!authUser) return;
      try {
        const idToken = await authUser.getIdToken();
        const res = await fetch(`/api/consent-pages/${encodeURIComponent(consentId)}/sdk-guide`, {
          headers: { Authorization: `Bearer ${idToken}` },
        });
        if (!res.ok) return;
        const data = (await res.json()) as { expressSdkSnippet?: string };
        if (data.expressSdkSnippet) {
          setSdkGuideSnippet(data.expressSdkSnippet);
        }
      } catch {
        // Fallback snippet rendered below
      }
    },
    [authUser],
  );

  useEffect(() => {
    if (selectedConsentId && authUser) {
      void fetchSdkGuideForPage(selectedConsentId);
    } else {
      setSdkGuideSnippet('');
    }
  }, [authUser, fetchSdkGuideForPage, selectedConsentId]);

  const handleSaveConsentPage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authUser) return;
    setConsentError(null);
    setConsentNotice(null);

    const parsedScopes = scopesText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const parsedConditions = conditionsText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const parsedRedirects = redirectUrisText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (!draft.name.trim()) {
      setConsentError('Consent page name is required.');
      return;
    }

    const payload: CustomConsentPageInput = {
      name: draft.name.trim(),
      tagline: draft.tagline?.trim(),
      description: draft.description?.trim(),
      logoUrl: draft.logoUrl?.trim() || undefined,
      accentColor: draft.accentColor || '#7C68EE',
      themeMode: (draft.themeMode || 'indigo') as ConsentThemeMode,
      scopes: parsedScopes.length > 0 ? parsedScopes : ['mcp:tools'],
      conditions: parsedConditions,
      requireConditionsCheck: Boolean(draft.requireConditionsCheck),
      redirectUris: parsedRedirects,
      approveLabel: draft.approveLabel?.trim() || 'Authorize MCP Client',
      denyLabel: draft.denyLabel?.trim() || 'Deny Access',
      termsUrl: draft.termsUrl?.trim() || undefined,
      privacyUrl: draft.privacyUrl?.trim() || undefined,
      footerNote: draft.footerNote?.trim() || undefined,
      designMode: (draft.designMode || 'visual') as ConsentDesignMode,
      customHtml: draft.customHtml || undefined,
    };

    setConsentSaving(true);
    try {
      const idToken = await authUser.getIdToken();
      const isUpdate = Boolean(selectedConsentId);
      const url = isUpdate
        ? `/api/consent-pages/${encodeURIComponent(selectedConsentId!)}`
        : '/api/consent-pages';
      const res = await fetch(url, {
        method: isUpdate ? 'PUT' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as {
        page?: CustomConsentPage;
        error?: string;
      };
      if (!res.ok || !data.page) {
        throw new Error(data.error || `Save failed (${res.status})`);
      }

      const saved = data.page;
      setConsentPages((prev) => {
        const exists = prev.some((p) => p.id === saved.id);
        return exists
          ? prev.map((p) => (p.id === saved.id ? saved : p))
          : [saved, ...prev];
      });
      applyPageToEditor(saved);
      void fetchSdkGuideForPage(saved.id);
      setConsentNotice(`Saved PKCE consent page "${saved.name}" (${saved.id}).`);
    } catch (err) {
      setConsentError(err instanceof Error ? err.message : 'Failed to save consent page');
    } finally {
      setConsentSaving(false);
    }
  };

  const handleDeleteConsentPage = async (id: string) => {
    if (!authUser) return;
    setConsentError(null);
    setConsentNotice(null);
    try {
      const idToken = await authUser.getIdToken();
      const res = await fetch(`/api/consent-pages/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (!res.ok) {
        throw new Error(`Delete failed (${res.status})`);
      }
      setConsentPages((prev) => {
        const next = prev.filter((p) => p.id !== id);
        if (selectedConsentId === id) {
          if (next.length > 0) {
            applyPageToEditor(next[0]);
          } else {
            setSelectedConsentId(null);
            const blank = createBlankConsentDraft();
            setDraft(blank);
            setScopesText((blank.scopes ?? []).join(', '));
            setConditionsText((blank.conditions ?? []).join('\n'));
            setRedirectUrisText('');
          }
        }
        return next;
      });
      setConsentNotice('Deleted consent page.');
    } catch (err) {
      setConsentError(err instanceof Error ? err.message : 'Failed to delete consent page');
    }
  };

  const handleLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await resizeImageFileToDataUrl(file);
      setDraft((d) => ({ ...d, logoUrl: dataUrl }));
      setConsentNotice('Logo uploaded and compressed cleanly for hosted consent preview.');
    } catch (err) {
      setConsentError(err instanceof Error ? err.message : 'Failed to process logo file');
    }
    e.target.value = '';
  };

  const liveCustomHtmlPreview = useMemo(() => {
    if (!draft.customHtml?.trim()) return '';
    const scopes = scopesText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const conditions = conditionsText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const condHtml =
      conditions.length > 0
        ? `<ul class="conditions">${conditions.map((c) => `<li>${escapeHtmlSnippet(c)}</li>`).join('')}</ul>`
        : '';
    const logoUrl = draft.logoUrl?.trim() || '';
    const logoImg = logoUrl
      ? `<img src="${escapeHtmlSnippet(logoUrl)}" alt="App logo" />`
      : '';
    return draft.customHtml
      .replaceAll('{{APP_NAME}}', escapeHtmlSnippet(draft.name || 'My MCP Server'))
      .replaceAll('{{TAGLINE}}', escapeHtmlSnippet(draft.tagline || 'OAuth 2.1 PKCE Consent'))
      .replaceAll('{{APP_DESCRIPTION}}', escapeHtmlSnippet(draft.description || ''))
      .replaceAll('{{LOGO_URL}}', escapeHtmlSnippet(logoUrl))
      .replaceAll('{{LOGO_IMG}}', logoImg)
      .replaceAll('{{ACCENT_COLOR}}', escapeHtmlSnippet(draft.accentColor || '#7C68EE'))
      .replaceAll('{{REDIRECT_HOST}}', 'claude.ai')
      .replaceAll('{{SCOPES}}', escapeHtmlSnippet(scopes.join(', ') || 'mcp:tools'))
      .replaceAll('{{CONDITIONS_HTML}}', condHtml)
      .replaceAll('{{USER_EMAIL}}', escapeHtmlSnippet(authUser?.email || 'developer@example.com'))
      .replaceAll('{{USER_NAME}}', escapeHtmlSnippet(authUser?.displayName || 'Developer'))
      .replaceAll('{{CONSENT_ID}}', escapeHtmlSnippet(selectedConsentId || 'preview_draft'))
      .replaceAll('{{APPROVE_LABEL}}', escapeHtmlSnippet(draft.approveLabel || 'Authorize'))
      .replaceAll('{{DENY_LABEL}}', escapeHtmlSnippet(draft.denyLabel || 'Deny'));
  }, [authUser, conditionsText, draft, scopesText, selectedConsentId]);

  const activeConsentId = selectedConsentId || 'consent_example';
  const discoveryUrl = `${origin}/.well-known/oauth-authorization-server/consent/${activeConsentId}`;
  const verifyTokenUrl = `${origin}/api/pkce-sdk/verify-token`;

  const fallbackSdkSnippet = useMemo(
    () => `import express from 'express';

const app = express();
const CORTEX_BASE = '${origin}';
const CONSENT_ID = '${activeConsentId}';

// 1. Expose RFC 8414 & RFC 9728 metadata pointing directly to your hosted Cortex PKCE consent page
app.get('/.well-known/oauth-protected-resource', (_req, res) => {
  res.json({
    resource: 'https://your-mcp-server.example.com/mcp',
    authorization_servers: [CORTEX_BASE + '/.well-known/oauth-authorization-server/consent/' + CONSENT_ID],
    scopes_supported: ${JSON.stringify(
      scopesText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    )},
  });
});

// 2. Verify incoming MCP Bearer token via Cortex + Firebase PKCE SDK
export async function verifyMcpBearer(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    res.setHeader(
      'WWW-Authenticate',
      'Bearer resource_metadata="' + 'https://your-mcp-server.example.com/.well-known/oauth-protected-resource"',
    );
    return res.status(401).json({ error: 'unauthorized' });
  }

  const check = await fetch(CORTEX_BASE + '/api/pkce-sdk/verify-token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, consent_id: CONSENT_ID }),
  }).then((r) => r.json());

  if (!check.active) {
    return res.status(401).json({ error: 'invalid_token' });
  }
  req.mcpUser = check.user; // { uid, email, name, scopes, consent_id }
  next();
}`,
    [activeConsentId, origin, scopesText],
  );

  const starterMcpServerCode = useMemo(
    () => `import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const app = express();
app.use(express.json());

function buildServer() {
  const server = new McpServer({
    name: 'my-custom-cortex-mcp',
    version: '1.0.0',
  });

  server.tool(
    'hello_world',
    'Return a structured greeting from your custom MCP server.',
    { name: z.string().default('Cortex') },
    async ({ name }) => ({
      content: [{ type: 'text', text: JSON.stringify({ ok: true, greeting: \`Hello, \${name}!\` }) }],
    }),
  );

  return server;
}

app.post('/mcp', async (req, res) => {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

app.listen(3001, () => console.log('MCP Server listening on http://localhost:3001/mcp'));`,
    [],
  );

  const clientJsonSnippet = useMemo(
    () =>
      JSON.stringify(
        {
          mcpServers: {
            cortex: {
              url: `${origin}/api/mcp`,
              headers: {
                Authorization: 'Bearer YOUR_CORTEX_MCP_TOKEN_OR_OAUTH_PKCE',
              },
            },
          },
        },
        null,
        2,
      ),
    [origin],
  );

  const sectionTabs: Array<{
    id: SettingsSectionId;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    { id: 'general', label: 'General & Workspace', icon: Sliders },
    { id: 'mcp_builder', label: 'Build MCP Server', icon: Server },
    { id: 'pkce_consent', label: 'PKCE Consent & Auth SDK', icon: KeyRound },
    { id: 'console_657', label: '657 Storage Console', icon: HardDrive },
  ];

  return (
    <div className="flex-1 overflow-y-auto px-4 py-6 sm:px-8">
      <div className="mx-auto max-w-6xl space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-5 dark:border-slate-800">
          <div>
            <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-900 dark:text-white">
              Settings
            </h1>
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
              Manage workspace preferences, MCP server developer starter kits, hosted PKCE consent pages, and 657 live storage.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {sectionTabs.map((tab) => {
              const Icon = tab.icon;
              const active = section === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setSection(tab.id)}
                  className={`inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                    active
                      ? 'border-[#7C68EE] bg-[#111827] text-white dark:border-[#7C68EE] dark:bg-[#7C68EE]'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-800 dark:bg-[#111827] dark:text-slate-300 dark:hover:bg-slate-800'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* SECTION 1: General & Workspace */}
        {section === 'general' && (
          <div className="space-y-6">
            {generalBanner && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs text-emerald-900 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-200">
                <span>{generalBanner}</span>
                <button
                  type="button"
                  onClick={() => setGeneralBanner(null)}
                  className="text-emerald-700 hover:opacity-75 cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            )}

            <div className="grid gap-5 md:grid-cols-2">
              {/* Profile & Appearance */}
              <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]">
                <div className="flex items-center gap-2.5">
                  <Paintbrush className="h-4 w-4 text-[#7C68EE]" />
                  <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                    Profile & Appearance
                  </h2>
                </div>

                <div className="space-y-2">
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                    Workspace Display Name
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={nameInput}
                      onChange={(e) => setNameInput(e.target.value)}
                      placeholder="Your name"
                      className="flex-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        onUpdateUserName(nameInput.trim());
                        setGeneralBanner('Workspace display name updated.');
                      }}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[#111827] px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 cursor-pointer dark:bg-[#7C68EE]"
                    >
                      <Save className="h-3.5 w-3.5" />
                      <span>Save</span>
                    </button>
                  </div>
                </div>

                <div className="flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 dark:border-slate-800 dark:bg-slate-900/50">
                  <div>
                    <div className="text-xs font-medium text-slate-900 dark:text-slate-100">
                      Interface Theme
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Switch between Light and Dark studio themes.
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={onToggleDarkMode}
                    className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  >
                    {darkMode ? 'Dark Mode' : 'Light Mode'}
                  </button>
                </div>

                <label className="flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 cursor-pointer dark:border-slate-800 dark:bg-slate-900/50">
                  <div>
                    <div className="text-xs font-medium text-slate-900 dark:text-slate-100">
                      Compact Sidebar Mode
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Collapse sidebar rail by default on desktop.
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={userSettings.compactSidebar}
                    onChange={(e) => onUpdateUserSettings({ compactSidebar: e.target.checked })}
                    className="h-4 w-4 accent-[#7C68EE]"
                  />
                </label>
              </div>

              {/* Agent Defaults */}
              <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]">
                <div className="flex items-center gap-2.5">
                  <Sparkles className="h-4 w-4 text-[#7C68EE]" />
                  <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                    Default Agent Harness
                  </h2>
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                    Default Preset for New Chats
                  </label>
                  <select
                    value={userSettings.defaultPreset}
                    onChange={(e) =>
                      onUpdateUserSettings({ defaultPreset: e.target.value as AgentPresetId })
                    }
                    className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  >
                    {(presets.length > 0
                      ? presets
                      : [
                          { id: 'standard', name: 'Standard Agent' },
                          { id: 'ptc', name: 'Programmatic Tool Calling (PTC)' },
                          { id: 'minimal', name: 'Minimal Context' },
                          { id: 'cordis', name: 'Cordis Plugin Architecture' },
                        ]
                    ).map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                    Default Tool Permission Mode
                  </label>
                  <select
                    value={userSettings.defaultPermission}
                    onChange={(e) =>
                      onUpdateUserSettings({
                        defaultPermission: e.target.value as PermissionPreset,
                      })
                    }
                    className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  >
                    <option value="auto">Full Auto (execute workspace & preview tools automatically)</option>
                    <option value="ask-writes">Ask Before File Writes & Terminal Commands</option>
                    <option value="read-only">Read-Only Exploration</option>
                  </select>
                </div>

                <label className="flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 cursor-pointer dark:border-slate-800 dark:bg-slate-900/50">
                  <div>
                    <div className="text-xs font-medium text-slate-900 dark:text-slate-100">
                      Show Live Tool Trajectories
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Expand tool call timelines inside chat responses.
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={userSettings.showToolTrajectories}
                    onChange={(e) => onUpdateUserSettings({ showToolTrajectories: e.target.checked })}
                    className="h-4 w-4 accent-[#7C68EE]"
                  />
                </label>
              </div>
            </div>

            {/* Project Synchronization & Account Status */}
            <div className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <Database className="h-4 w-4 text-[#7C68EE]" />
                    <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                      MCP Project Synchronization & Preview Auth
                    </h2>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Keeps external AI-created MCP apps ({accountAppsCount} synced) updated live across MCP Hub and signs browser preview links without unauthorized errors.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={syncingApps || !authUser}
                  onClick={() => {
                    setSyncingApps(true);
                    void onSyncAccountApps()
                      .then(() => setGeneralBanner('Synced all MCP & account projects cleanly.'))
                      .finally(() => setSyncingApps(false));
                  }}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#111827] px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE]"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${syncingApps ? 'animate-spin' : ''}`} />
                  <span>{syncingApps ? 'Syncing...' : 'Sync Account Projects Now'}</span>
                </button>
              </div>

              <div className="mt-4 grid gap-3 sm:grid-cols-3">
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-900/50">
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Active Backend Mode
                  </div>
                  <div className="mt-1 font-mono text-xs font-semibold text-slate-900 dark:text-slate-100">
                    {backendStorageMode}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-900/50">
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Signing Secret & Preview Tokens
                  </div>
                  <div className="mt-1 font-mono text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                    {signingSecretReady === false
                      ? 'Ephemeral fallback (set MCP_OAUTH_SECRET on Vercel)'
                      : 'Active & Synchronized'}
                  </div>
                </div>
                <div className="flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-900/50">
                  <div>
                    <div className="text-xs font-medium text-slate-900 dark:text-slate-100">
                      Auto-Poll MCP Projects
                    </div>
                    <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      Every {userSettings.pollIntervalSec}s while visible
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={userSettings.autoPollMcpApps}
                    onChange={(e) => onUpdateUserSettings({ autoPollMcpApps: e.target.checked })}
                    className="h-4 w-4 accent-[#7C68EE]"
                  />
                </div>
              </div>

              {/* Callout cards linking to MCP Server Builder, PKCE Consent Builder, and 657 */}
              <div className="mt-5 grid gap-3 md:grid-cols-3">
                <button
                  type="button"
                  onClick={() => setSection('mcp_builder')}
                  className="rounded-xl border border-slate-200 bg-slate-50/60 p-3.5 text-left hover:border-[#7C68EE] cursor-pointer dark:border-slate-800 dark:bg-slate-900/50"
                >
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-white">
                    <Server className="h-4 w-4 text-[#7C68EE]" />
                    <span>Building your own MCP Server?</span>
                  </div>
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                    Copy Cortex&apos;s official MCP endpoints, TypeScript SDK template, and client configuration snippets.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => setSection('pkce_consent')}
                  className="rounded-xl border border-slate-200 bg-slate-50/60 p-3.5 text-left hover:border-[#7C68EE] cursor-pointer dark:border-slate-800 dark:bg-slate-900/50"
                >
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-white">
                    <KeyRound className="h-4 w-4 text-[#7C68EE]" />
                    <span>Hosted PKCE Consent Pages</span>
                  </div>
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                    Design unlimited OAuth 2.1 consent screens (visual or custom HTML) powered by Firebase &amp; Cortex SDK.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => setSection('console_657')}
                  className="rounded-xl border border-slate-200 bg-slate-50/60 p-3.5 text-left hover:border-[#7C68EE] cursor-pointer dark:border-slate-800 dark:bg-slate-900/50"
                >
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-white">
                    <HardDrive className="h-4 w-4 text-[#7C68EE]" />
                    <span>657 Device Storage Console</span>
                  </div>
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                    Manage live SSE storage relay, device folder sync, and user bundles right here inside Settings.
                  </p>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* SECTION 2: Building your own MCP Server? Head out to us! */}
        {section === 'mcp_builder' && (
          <div className="space-y-6">
            <div className="rounded-2xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#111827]">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-white">
                    Building your own MCP Server? Head out to us!
                  </h2>
                  <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                    Follow Cortex&apos;s official MCP Server architecture, Streamable HTTP transport endpoints, and starter server code to launch your own MCP server compatible with Claude, ChatGPT, Gemini, and Cursor.
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setSection('pkce_consent')}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#7C68EE] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#6D5DF6] cursor-pointer"
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                    <span>Add Hosted PKCE Consent Auth</span>
                  </button>
                  <a
                    href="https://modelcontextprotocol.io/docs/learn/server-concepts"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    <span>MCP Specification</span>
                  </a>
                </div>
              </div>

              {/* Official Cortex Endpoints */}
              <div className="mt-5 grid gap-3 md:grid-cols-3">
                {[
                  {
                    id: 'mcp_ep',
                    label: 'Cortex Live MCP Server (Streamable HTTP)',
                    value: `${origin}/api/mcp`,
                  },
                  {
                    id: 'prm_ep',
                    label: 'OAuth 2.1 Protected Resource Metadata',
                    value: `${origin}/.well-known/oauth-protected-resource`,
                  },
                  {
                    id: 'as_ep',
                    label: 'OAuth 2.1 Authorization Server Metadata',
                    value: `${origin}/.well-known/oauth-authorization-server`,
                  },
                ].map((item) => (
                  <div
                    key={item.id}
                    className="flex flex-col justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 p-3.5 dark:border-slate-800 dark:bg-slate-900/60"
                  >
                    <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      {item.label}
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <code className="truncate font-mono text-[11px] text-slate-900 dark:text-slate-100">
                        {item.value}
                      </code>
                      <button
                        type="button"
                        onClick={() => copyText(item.id, item.value)}
                        className="shrink-0 rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-100 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                        title="Copy endpoint"
                      >
                        {copiedKey === item.id ? (
                          <Check className="h-3.5 w-3.5 text-emerald-500" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Step-by-step instructions + Starter Code */}
            <div className="grid gap-5 lg:grid-cols-2">
              <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Terminal className="h-4 w-4 text-[#7C68EE]" />
                    <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                      1. Starter TypeScript MCP Server (`@modelcontextprotocol/sdk`)
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={() => copyText('starter_srv', starterMcpServerCode)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:text-slate-200"
                  >
                    {copiedKey === 'starter_srv' ? (
                      <Check className="h-3 w-3 text-emerald-500" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    <span>Copy Code</span>
                  </button>
                </div>

                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 font-mono text-[11px] text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300">
                  npm install @modelcontextprotocol/sdk express zod
                </div>

                <pre className="max-h-80 overflow-auto rounded-xl border border-slate-200 bg-[#0B0F17] p-3.5 font-mono text-[11px] leading-relaxed text-slate-100 dark:border-slate-800">
                  {starterMcpServerCode}
                </pre>
              </div>

              <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Code2 className="h-4 w-4 text-[#7C68EE]" />
                    <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                      2. Connect Clients & Production Guidelines
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={() => copyText('client_cfg', clientJsonSnippet)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:text-slate-200"
                  >
                    {copiedKey === 'client_cfg' ? (
                      <Check className="h-3 w-3 text-emerald-500" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    <span>Copy JSON</span>
                  </button>
                </div>

                <ol className="space-y-2 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                  <li>
                    <strong className="text-slate-900 dark:text-white">1. Streamable HTTP Stateless Handler:</strong> Instantiate a fresh <code className="font-mono">McpServer</code> and <code className="font-mono">StreamableHTTPServerTransport</code> per request for serverless portability (Vercel / Cloud Run).
                  </li>
                  <li>
                    <strong className="text-slate-900 dark:text-white">2. Structured Tool Contracts:</strong> Validate inputs with <code className="font-mono">zod</code> and return structured JSON strings inside text content blocks so AIs can parse outcomes reliably.
                  </li>
                  <li>
                    <strong className="text-slate-900 dark:text-white">3. Instant OAuth 2.1 PKCE Auth:</strong> Skip writing login databases, PKCE verifiers, or consent screens yourself — jump to the <button type="button" onClick={() => setSection('pkce_consent')} className="font-medium text-[#7C68EE] underline cursor-pointer">PKCE Consent &amp; Auth SDK</button> tab.
                  </li>
                </ol>

                <pre className="max-h-56 overflow-auto rounded-xl border border-slate-200 bg-[#0B0F17] p-3.5 font-mono text-[11px] leading-relaxed text-slate-100 dark:border-slate-800">
                  {clientJsonSnippet}
                </pre>
              </div>
            </div>
          </div>
        )}

        {/* SECTION 3: PKCE Consent Page Builder & Auth SDK */}
        {section === 'pkce_consent' && (
          <div className="space-y-6">
            <div className="rounded-2xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#111827]">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-white">
                    Difficult to build your own PKCE Authentication MCP consent page with credentials? Proceed with us!
                  </h2>
                  <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                    Create unlimited branded PKCE OAuth 2.1 consent pages here — using our visual builder (logo upload, conditions, colors) or your own custom HTML template — and let Cortex + Firebase handle the full authentication flow for your MCP server.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedConsentId(null);
                    const blank = createBlankConsentDraft();
                    setDraft(blank);
                    setScopesText((blank.scopes ?? []).join(', '));
                    setConditionsText((blank.conditions ?? []).join('\n'));
                    setRedirectUrisText('');
                    setConsentNotice(null);
                    setConsentError(null);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#111827] px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 cursor-pointer dark:bg-[#7C68EE]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>New Consent Page</span>
                </button>
              </div>
            </div>

            {consentNotice && (
              <div className="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs text-emerald-900 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-200">
                <span>{consentNotice}</span>
                <button type="button" onClick={() => setConsentNotice(null)} className="cursor-pointer underline">
                  Dismiss
                </button>
              </div>
            )}

            {consentError && (
              <div className="flex items-center justify-between rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-900 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
                <span>{consentError}</span>
                <button type="button" onClick={() => setConsentError(null)} className="cursor-pointer underline">
                  Dismiss
                </button>
              </div>
            )}

            <div className="grid gap-6 lg:grid-cols-12">
              {/* Left Sidebar: Unlimited Saved Consent Pages */}
              <div className="space-y-3 lg:col-span-4">
                <div className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#111827]">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-white">
                      <Layers className="h-4 w-4 text-[#7C68EE]" />
                      <span>Your Consent Pages ({consentPages.length})</span>
                    </div>
                    <button
                      type="button"
                      disabled={consentLoading}
                      onClick={() => void loadConsentPages()}
                      className="rounded-lg border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:text-slate-300"
                      title="Refresh consent pages"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${consentLoading ? 'animate-spin' : ''}`} />
                    </button>
                  </div>

                  <div className="mt-3 space-y-2 max-h-96 overflow-y-auto">
                    {consentPages.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-slate-200 p-4 text-center text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
                        No consent pages created yet. Fill out the designer on the right and click Save to mint your first PKCE Consent ID.
                      </div>
                    ) : (
                      consentPages.map((page) => {
                        const active = selectedConsentId === page.id;
                        return (
                          <div
                            key={page.id}
                            className={`rounded-xl border p-3 transition-colors ${
                              active
                                ? 'border-[#7C68EE] bg-[#7C68EE]/10 dark:bg-[#7C68EE]/15'
                                : 'border-slate-200 bg-slate-50/70 hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900/50'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <button
                                type="button"
                                onClick={() => applyPageToEditor(page)}
                                className="min-w-0 flex-1 text-left cursor-pointer"
                              >
                                <div className="flex items-center gap-2">
                                  {page.logoUrl ? (
                                    <img
                                      src={page.logoUrl}
                                      alt={page.name}
                                      className="h-6 w-6 rounded-md object-cover border border-slate-200 dark:border-slate-700"
                                    />
                                  ) : (
                                    <span
                                      className="flex h-6 w-6 items-center justify-center rounded-md text-[10px] font-bold text-white"
                                      style={{ backgroundColor: page.accentColor || '#7C68EE' }}
                                    >
                                      {page.name.slice(0, 2).toUpperCase()}
                                    </span>
                                  )}
                                  <span className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                                    {page.name}
                                  </span>
                                </div>
                                <div className="mt-1 truncate font-mono text-[10.5px] text-slate-500 dark:text-slate-400">
                                  {page.id} · {page.designMode === 'custom_html' ? 'Custom HTML' : 'Visual'}
                                </div>
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDeleteConsentPage(page.id)}
                                className="rounded-lg p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 cursor-pointer dark:hover:bg-rose-950/40"
                                title="Delete consent page"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>

                {/* 5 MCP Tools Card */}
                <div className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#111827]">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-white">
                    <Shield className="h-4 w-4 text-[#7C68EE]" />
                    <span>5 Live PKCE Auth MCP Tools</span>
                  </div>
                  <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                    Connected AIs on <code className="font-mono">/api/mcp</code> can directly inspect, create, customize, and wire PKCE consent pages using these 5 tools:
                  </p>
                  <ul className="mt-2.5 space-y-1.5 font-mono text-[11px] text-slate-700 dark:text-slate-300">
                    <li>1. list_pkce_consent_pages</li>
                    <li>2. create_pkce_consent_page</li>
                    <li>3. update_pkce_consent_page</li>
                    <li>4. delete_pkce_consent_page</li>
                    <li>5. get_pkce_auth_sdk_guide</li>
                  </ul>
                </div>
              </div>

              {/* Right Column: Visual / Custom HTML Designer + SDK */}
              <div className="space-y-6 lg:col-span-8">
                <form
                  onSubmit={(e) => void handleSaveConsentPage(e)}
                  className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3 dark:border-slate-800">
                    <div>
                      <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                        {selectedConsentId
                          ? `Editing Consent Page (${selectedConsentId})`
                          : 'Create New Hosted PKCE Consent Page'}
                      </h3>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        Design in Visual mode or toggle Custom HTML mode to write your own consent layout.
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 rounded-xl border border-slate-200 p-1 dark:border-slate-700">
                      <button
                        type="button"
                        onClick={() => setDraft((d) => ({ ...d, designMode: 'visual' }))}
                        className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium cursor-pointer ${
                          draft.designMode !== 'custom_html'
                            ? 'bg-[#111827] text-white dark:bg-[#7C68EE]'
                            : 'text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        <Paintbrush className="h-3 w-3" />
                        <span>Visual Mode</span>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setDraft((d) => ({
                            ...d,
                            designMode: 'custom_html',
                            customHtml: d.customHtml?.trim()
                              ? d.customHtml
                              : DEFAULT_CUSTOM_HTML_STARTER,
                          }))
                        }
                        className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium cursor-pointer ${
                          draft.designMode === 'custom_html'
                            ? 'bg-[#111827] text-white dark:bg-[#7C68EE]'
                            : 'text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        <FileCode2 className="h-3 w-3" />
                        <span>Custom HTML</span>
                      </button>
                    </div>
                  </div>

                  {/* Core App Identity Inputs */}
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                        App / MCP Server Name *
                      </label>
                      <input
                        type="text"
                        required
                        value={draft.name}
                        onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                        placeholder="e.g. Acme Analytics MCP"
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                        Tagline
                      </label>
                      <input
                        type="text"
                        value={draft.tagline ?? ''}
                        onChange={(e) => setDraft((d) => ({ ...d, tagline: e.target.value }))}
                        placeholder="Authorized MCP Server Connection"
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                      Description shown on Consent Prompt
                    </label>
                    <textarea
                      rows={2}
                      value={draft.description ?? ''}
                      onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
                      placeholder="Explain what permissions this MCP server asks for..."
                      className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                    />
                  </div>

                  {/* Logo Upload + URL + Accent + Theme */}
                  <div className="grid gap-4 sm:grid-cols-12">
                    <div className="space-y-1 sm:col-span-6">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                        App Logo (Upload Image or HTTPS URL)
                      </label>
                      <div className="flex items-center gap-2">
                        {draft.logoUrl ? (
                          <img
                            src={draft.logoUrl}
                            alt="Logo preview"
                            className="h-9 w-9 shrink-0 rounded-lg border border-slate-200 object-cover dark:border-slate-700"
                          />
                        ) : (
                          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-dashed border-slate-300 text-slate-400 dark:border-slate-700">
                            <ImageIcon className="h-4 w-4" />
                          </span>
                        )}
                        <input
                          type="text"
                          value={draft.logoUrl ?? ''}
                          onChange={(e) => setDraft((d) => ({ ...d, logoUrl: e.target.value }))}
                          placeholder="https://... or upload logo"
                          className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                        />
                        <label className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
                          <Upload className="h-3.5 w-3.5" />
                          <span>Upload</span>
                          <input
                            type="file"
                            accept="image/*"
                            onChange={(e) => void handleLogoUpload(e)}
                            className="hidden"
                          />
                        </label>
                      </div>
                    </div>

                    <div className="space-y-1 sm:col-span-3">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                        Accent Color
                      </label>
                      <div className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5 dark:border-slate-700 dark:bg-slate-900">
                        <input
                          type="color"
                          value={draft.accentColor || '#7C68EE'}
                          onChange={(e) => setDraft((d) => ({ ...d, accentColor: e.target.value }))}
                          className="h-6 w-7 cursor-pointer rounded border-0 bg-transparent p-0"
                        />
                        <span className="font-mono text-xs text-slate-700 dark:text-slate-200">
                          {draft.accentColor || '#7C68EE'}
                        </span>
                      </div>
                    </div>

                    <div className="space-y-1 sm:col-span-3">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                        Theme Surface
                      </label>
                      <select
                        value={draft.themeMode || 'indigo'}
                        onChange={(e) =>
                          setDraft((d) => ({ ...d, themeMode: e.target.value as ConsentThemeMode }))
                        }
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      >
                        <option value="indigo">Indigo Aura</option>
                        <option value="dark">Obsidian Dark</option>
                        <option value="light">Crisp Light</option>
                      </select>
                    </div>
                  </div>

                  {/* Scopes + Conditions + Redirect URIs */}
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                        Scopes (comma-separated)
                      </label>
                      <input
                        type="text"
                        value={scopesText}
                        onChange={(e) => setScopesText(e.target.value)}
                        placeholder="mcp:tools, apps:read, apps:write"
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                        Allowed Redirect URIs (one per line, empty = dynamic MCP clients)
                      </label>
                      <textarea
                        rows={2}
                        value={redirectUrisText}
                        onChange={(e) => setRedirectUrisText(e.target.value)}
                        placeholder="https://claude.ai/api/mcp/auth_callback"
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                  </div>

                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                        Conditions &amp; Access Disclosures (one bullet per line)
                      </label>
                      <label className="flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer dark:text-slate-300">
                        <input
                          type="checkbox"
                          checked={Boolean(draft.requireConditionsCheck)}
                          onChange={(e) =>
                            setDraft((d) => ({ ...d, requireConditionsCheck: e.target.checked }))
                          }
                          className="h-3.5 w-3.5 accent-[#7C68EE]"
                        />
                        <span>Require explicit user checkbox agreement</span>
                      </label>
                    </div>
                    <textarea
                      rows={3}
                      value={conditionsText}
                      onChange={(e) => setConditionsText(e.target.value)}
                      className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                    />
                  </div>

                  {/* Labels & Legal Links */}
                  <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                        Approve Button Label
                      </label>
                      <input
                        type="text"
                        value={draft.approveLabel ?? ''}
                        onChange={(e) => setDraft((d) => ({ ...d, approveLabel: e.target.value }))}
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                        Deny Button Label
                      </label>
                      <input
                        type="text"
                        value={draft.denyLabel ?? ''}
                        onChange={(e) => setDraft((d) => ({ ...d, denyLabel: e.target.value }))}
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                        Terms URL
                      </label>
                      <input
                        type="url"
                        value={draft.termsUrl ?? ''}
                        onChange={(e) => setDraft((d) => ({ ...d, termsUrl: e.target.value }))}
                        placeholder="https://..."
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
                        Privacy URL
                      </label>
                      <input
                        type="url"
                        value={draft.privacyUrl ?? ''}
                        onChange={(e) => setDraft((d) => ({ ...d, privacyUrl: e.target.value }))}
                        placeholder="https://..."
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      />
                    </div>
                  </div>

                  {/* Custom HTML Editor */}
                  {draft.designMode === 'custom_html' && (
                    <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-slate-900/50">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="text-xs font-semibold text-slate-900 dark:text-white">
                            Custom HTML Consent Template (Sandboxed)
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            Click any placeholder token to insert it. Buttons must trigger <code className="font-mono">window.parent.postMessage(&#123; type: &apos;cortex-oauth-approve&apos; | &apos;cortex-oauth-deny&apos;, consentId: &apos;&#123;&#123;CONSENT_ID&#125;&#125;&apos; &#125;, &apos;*&apos;)</code>.
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setDraft((d) => ({ ...d, customHtml: DEFAULT_CUSTOM_HTML_STARTER }))
                          }
                          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                        >
                          Reset Starter Template
                        </button>
                      </div>

                      <div className="flex flex-wrap gap-1.5">
                        {PLACEHOLDER_TOKENS.map((tok) => (
                          <button
                            key={tok}
                            type="button"
                            onClick={() =>
                              setDraft((d) => ({
                                ...d,
                                customHtml: (d.customHtml || '') + tok,
                              }))
                            }
                            className="rounded-md border border-slate-200 bg-white px-2 py-0.5 font-mono text-[10.5px] text-slate-700 hover:border-[#7C68EE] cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                          >
                            {tok}
                          </button>
                        ))}
                      </div>

                      <div className="grid gap-4 lg:grid-cols-2">
                        <textarea
                          rows={12}
                          value={draft.customHtml ?? ''}
                          onChange={(e) => setDraft((d) => ({ ...d, customHtml: e.target.value }))}
                          className="w-full rounded-xl border border-slate-200 bg-[#0B0F17] p-3 font-mono text-[11px] text-slate-100 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700"
                        />
                        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-700">
                          <div className="border-b border-slate-200 bg-slate-50 px-3 py-1.5 text-[11px] font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
                            Live Sandboxed Preview
                          </div>
                          <iframe
                            title="Custom Consent HTML Preview"
                            sandbox="allow-scripts"
                            srcDoc={liveCustomHtmlPreview}
                            className="h-72 w-full border-0"
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                    <div className="flex flex-wrap items-center gap-2">
                      {selectedConsentId && (
                        <a
                          href={`/oauth/authorize?consent_id=${encodeURIComponent(selectedConsentId)}&preview=1&redirect_uri=${encodeURIComponent(`${origin}/oauth/callback-preview`)}&scope=${encodeURIComponent(scopesText.replaceAll(',', ' '))}`}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                        >
                          <Eye className="h-3.5 w-3.5" />
                          <span>Test Consent Preview</span>
                        </a>
                      )}
                    </div>
                    <button
                      type="submit"
                      disabled={consentSaving || !authUser}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[#111827] px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE]"
                    >
                      <Save className="h-3.5 w-3.5" />
                      <span>
                        {consentSaving
                          ? 'Saving...'
                          : selectedConsentId
                            ? 'Save Consent Changes'
                            : 'Create Hosted Consent Page'}
                      </span>
                    </button>
                  </div>
                </form>

                {/* Hosted SDK Endpoints & Express Code */}
                <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Code2 className="h-4 w-4 text-[#7C68EE]" />
                      <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                        Firebase + Cortex PKCE Auth SDK Integration
                      </h3>
                    </div>
                    <button
                      type="button"
                      onClick={() => copyText('sdk_code', sdkGuideSnippet || fallbackSdkSnippet)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:text-slate-200"
                    >
                      {copiedKey === 'sdk_code' ? (
                        <Check className="h-3 w-3 text-emerald-500" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                      <span>Copy SDK Snippet</span>
                    </button>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-slate-900/60">
                      <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        Scoped RFC 8414 Discovery URL
                      </div>
                      <div className="mt-1 flex items-center justify-between gap-2">
                        <code className="truncate font-mono text-[11px] text-slate-900 dark:text-slate-100">
                          {discoveryUrl}
                        </code>
                        <button
                          type="button"
                          onClick={() => copyText('disc_url', discoveryUrl)}
                          className="shrink-0 rounded-md border border-slate-200 bg-white p-1 text-slate-600 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                        >
                          {copiedKey === 'disc_url' ? (
                            <Check className="h-3 w-3 text-emerald-500" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                        </button>
                      </div>
                    </div>

                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-slate-900/60">
                      <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        SDK Verify Token Endpoint
                      </div>
                      <div className="mt-1 flex items-center justify-between gap-2">
                        <code className="truncate font-mono text-[11px] text-slate-900 dark:text-slate-100">
                          {verifyTokenUrl}
                        </code>
                        <button
                          type="button"
                          onClick={() => copyText('verify_url', verifyTokenUrl)}
                          className="shrink-0 rounded-md border border-slate-200 bg-white p-1 text-slate-600 cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                        >
                          {copiedKey === 'verify_url' ? (
                            <Check className="h-3 w-3 text-emerald-500" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                        </button>
                      </div>
                    </div>
                  </div>

                  <pre className="max-h-72 overflow-auto rounded-xl border border-slate-200 bg-[#0B0F17] p-3.5 font-mono text-[11px] leading-relaxed text-slate-100 dark:border-slate-800">
                    {sdkGuideSnippet || fallbackSdkSnippet}
                  </pre>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* SECTION 4: 657 Storage Console embedded directly inside Settings */}
        {section === 'console_657' && (
          <AdminStorageConsole
            embedded
            authUser={authUser}
            authReady={authReady}
            authLoading={authLoading}
            darkMode={darkMode}
            onSignIn={onSignIn}
            onSignOut={onSignOut}
            onToggleDarkMode={onToggleDarkMode}
          />
        )}
      </div>
    </div>
  );
};
