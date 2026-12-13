import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  Check,
  Code2,
  KeyRound,
  Layers,
  Lock,
  LogIn,
  Moon,
  RefreshCw,
  ShieldCheck,
  Sun,
  Terminal,
} from 'lucide-react';
import { CortexLogoMark } from './CortexOrb.tsx';
import { McpAppIcon } from './McpAppIcons.tsx';

interface LandingPageProps {
  authLoading: boolean;
  errorMessage: string | null;
  darkMode: boolean;
  onSignIn: () => Promise<void>;
  onToggleDarkMode: () => void;
}

interface LandingMcpApp {
  id: string;
  name: string;
  category: string;
  summary: string;
  tools: string[];
}

const LANDING_MCP_APPS: LandingMcpApp[] = [
  {
    id: 'cortex-backend',
    name: 'Cortex Account Apps',
    category: 'Apps & Hosting',
    summary: 'Create, inspect, preview, and persist multi-file web apps directly to your account.',
    tools: ['create_app', 'list_apps', 'read_app'],
  },
  {
    id: 'github',
    name: 'GitHub',
    category: 'Code & Deploy',
    summary: 'Search repositories, inspect branches and files, and push generated apps via PKCE OAuth.',
    tools: ['search_repositories', 'get_file_contents', 'push_github'],
  },
  {
    id: 'vercel',
    name: 'Vercel',
    category: 'Code & Deploy',
    summary: 'Generate deployment configs, validate bundles, and ship live production previews.',
    tools: ['prepare_deployment', 'preflight_build_check'],
  },
  {
    id: 'google-tools',
    name: 'Google Tools',
    category: 'Research & Docs',
    summary: 'Run grounded Google Search queries and export structured Docs and Sheets reports.',
    tools: ['google_search', 'export_sheets_csv', 'export_doc_markdown'],
  },
  {
    id: 'puppeteer-browser',
    name: 'Chromium & DOM QA',
    category: 'Testing & Browser',
    summary: 'Inspect rendered DOM structure, console output, and production readiness.',
    tools: ['audit_html_dom', 'playwright_inspect'],
  },
  {
    id: 'terminal-sandbox',
    name: 'Terminal Sandbox',
    category: 'Workspace Core',
    summary: 'Run POSIX workspace commands, Node/TypeScript scripts, and build diagnostics.',
    tools: ['exec'],
  },
  {
    id: 'filesystem',
    name: 'Filesystem',
    category: 'Workspace Core',
    summary: 'Read, write, search, and manage project trees across your active workspace.',
    tools: ['list_tree', 'read_text'],
  },
  {
    id: 'code-intel',
    name: 'Code Intelligence',
    category: 'Workspace Core',
    summary: 'AST symbol extraction, reference lookup, and TypeScript/esbuild validation.',
    tools: ['validate_syntax'],
  },
  {
    id: 'postgres-sql',
    name: 'PostgreSQL',
    category: 'Data & Edge',
    summary: 'Validate SQL DDL schemas, generate migrations, and inspect table structures.',
    tools: ['scaffold_schema'],
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare Workers',
    category: 'Data & Edge',
    summary: 'Scaffold edge TypeScript handlers and wrangler deployment configurations.',
    tools: ['scaffold_worker'],
  },
  {
    id: 'linear',
    name: 'Linear',
    category: 'Team & Planning',
    summary: 'Draft structured engineering sprint specs and issue checklists from context.',
    tools: ['create_issue_spec'],
  },
  {
    id: 'notion',
    name: 'Notion',
    category: 'Team & Planning',
    summary: 'Convert codebase architecture and release notes into Notion-ready Markdown.',
    tools: ['create_page_markdown'],
  },
  {
    id: 'slack',
    name: 'Slack',
    category: 'Team & Planning',
    summary: 'Compose validated Slack Block Kit release summaries and deploy notifications.',
    tools: ['build_blockkit_payload'],
  },
  {
    id: 'memory-graph',
    name: 'Memory Graph',
    category: 'Reasoning & Web',
    summary: 'Persist project facts and session decisions across different AI agents.',
    tools: ['read_graph'],
  },
  {
    id: 'sequential-thinking',
    name: 'Sequential Thinking',
    category: 'Reasoning & Web',
    summary: 'Record structured step-by-step architectural reasoning and hypothesis logs.',
    tools: ['record_thought'],
  },
  {
    id: 'fetch-http',
    name: 'Web Fetch',
    category: 'Reasoning & Web',
    summary: 'SSRF-guarded public HTTP fetcher turning web docs into clean context.',
    tools: ['fetch_url'],
  },
];

type ClientDemoId = 'gemini' | 'gpt' | 'claude' | 'universal';

const CLIENT_DEMOS: Record<
  ClientDemoId,
  {
    name: string;
    subtitle: string;
    quotaNote: string;
    authFlow: string;
    scopes: string[];
  }
> = {
  gemini: {
    name: 'Google Gemini',
    subtitle: 'Gemini CLI & Web Connectors',
    quotaNote: 'Free tier or Gemini Pro quota active — full access to all 16 MCP servers.',
    authFlow: 'OAuth 2.1 Authorization Code + PKCE (S256) via /oauth/authorize',
    scopes: ['mcp:tools', 'mcp:apps', 'mcp:terminal'],
  },
  gpt: {
    name: 'ChatGPT / OpenAI',
    subtitle: 'Custom MCP Connector & Responses API',
    quotaNote: 'Switched from Gemini after hitting limit? Reconnect in 1 click—same apps & files.',
    authFlow: 'Dynamic Client Registration (/oauth/register) + PKCE S256',
    scopes: ['mcp:tools', 'mcp:apps', 'mcp:terminal'],
  },
  claude: {
    name: 'Claude',
    subtitle: 'Claude Desktop, Web & Claude Code',
    quotaNote: 'Continue coding with Claude using the identical workspace, GitHub & Vercel links.',
    authFlow: 'OAuth 2.1 Protected Resource Discovery + PKCE S256',
    scopes: ['mcp:tools', 'mcp:apps', 'mcp:terminal'],
  },
  universal: {
    name: 'Cursor / Any PKCE Client',
    subtitle: 'VS Code, Windsurf, CLI & Custom Agents',
    quotaNote: 'Use your own PKCE login or account-scoped Bearer token with any MCP-compatible AI.',
    authFlow: 'RFC 7636 PKCE Challenge or Account-Scoped Bearer Token',
    scopes: ['mcp:tools', 'mcp:apps', 'mcp:terminal'],
  },
};

const CATEGORIES = ['All Apps', 'Apps & Hosting', 'Code & Deploy', 'Workspace Core', 'Data & Edge', 'Team & Planning', 'Reasoning & Web', 'Research & Docs', 'Testing & Browser'] as const;

export const LandingPage: React.FC<LandingPageProps> = ({
  authLoading,
  errorMessage,
  darkMode,
  onSignIn,
  onToggleDarkMode,
}) => {
  const [selectedClient, setSelectedClient] = useState<ClientDemoId>('gemini');
  const [selectedCategory, setSelectedCategory] = useState<string>('All Apps');

  const endpointPreview =
    typeof window !== 'undefined' ? `${window.location.origin}/api/mcp` : 'https://cortex.app/api/mcp';

  const visibleApps = useMemo(() => {
    if (selectedCategory === 'All Apps') return LANDING_MCP_APPS;
    return LANDING_MCP_APPS.filter((a) => a.category === selectedCategory);
  }, [selectedCategory]);

  const activeClientDemo = CLIENT_DEMOS[selectedClient];

  return (
    <div className="cortex-landing min-h-dvh w-full overflow-x-hidden bg-[#F7F7FA] text-slate-900 dark:bg-[#090D16] dark:text-slate-100">
      {/* Top Bar: 3 balanced zones, single row, zero pill clutter */}
      <header className="sticky top-0 z-40 h-16 border-b border-slate-200/80 bg-[#F7F7FA]/90 backdrop-blur-md dark:border-slate-800/80 dark:bg-[#090D16]/90">
        <div className="mx-auto flex h-full max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
          <a href="#top" className="flex shrink-0 items-center gap-2.5 whitespace-nowrap">
            <CortexLogoMark size={28} />
            <span className="font-display text-lg font-bold tracking-tight text-slate-900 dark:text-white">
              Cortex
            </span>
          </a>

          <nav
            aria-label="Landing navigation"
            className="hidden md:flex items-center gap-7 text-sm font-medium text-slate-600 dark:text-slate-300"
          >
            <a
              href="#capabilities"
              className="whitespace-nowrap transition-colors hover:text-slate-900 dark:hover:text-white"
            >
              Why Cortex
            </a>
            <a
              href="#pkce-switch"
              className="whitespace-nowrap transition-colors hover:text-slate-900 dark:hover:text-white"
            >
              PKCE Auth Flow
            </a>
            <a
              href="#integrations"
              className="whitespace-nowrap transition-colors hover:text-slate-900 dark:hover:text-white"
            >
              Connected MCP Hub
            </a>
          </nav>

          <div className="flex shrink-0 items-center gap-2.5">
            <button
              type="button"
              onClick={onToggleDarkMode}
              aria-label={darkMode ? 'Switch to Light theme' : 'Switch to Dark theme'}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-600 transition-colors hover:bg-slate-100 cursor-pointer dark:border-slate-800 dark:bg-[#111827] dark:text-slate-300 dark:hover:bg-slate-800"
            >
              {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
            <button
              type="button"
              disabled={authLoading}
              onClick={() => void onSignIn()}
              className="inline-flex h-10 shrink-0 items-center gap-2 whitespace-nowrap rounded-xl bg-[#111827] px-4 text-xs sm:text-sm font-semibold text-white transition-colors hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE] dark:hover:bg-[#6B56E6]"
            >
              <LogIn className="h-4 w-4 shrink-0" />
              <span>{authLoading ? 'Signing in...' : 'Sign in'}</span>
            </button>
          </div>
        </div>
      </header>

      <main id="top">
        {/* Hero Section */}
        <section className="mx-auto max-w-6xl px-4 pt-12 pb-16 sm:px-6 sm:pt-16 sm:pb-20">
          <div className="grid grid-cols-1 items-start gap-10 lg:grid-cols-12 lg:gap-12">
            {/* Hero Left: Value Proposition */}
            <div className="lg:col-span-6 space-y-6">
              <div className="font-mono text-xs font-medium tracking-wide text-[#6D5DF6] dark:text-[#A78BFA]">
                Cortex | The Development Model Context Protocol Panel of AI Agents
              </div>

              <h1
                className="font-display font-bold tracking-tight text-slate-950 dark:text-white"
                style={{ fontSize: 'clamp(2.25rem, 4.1vw, 3.55rem)', lineHeight: 1.08 }}
              >
                One control plane. Every AI agent. Your entire engineering stack.
              </h1>

              <p className="max-w-xl text-base leading-relaxed text-slate-600 dark:text-slate-300">
                Cortex gives AI agents a connected engineering environment: GitHub and Vercel workflows, browser QA, terminal execution, project workspaces, app building, and persistent context. Bring the AI you already use. Cortex supplies the tools and the control plane.
              </p>

              <p className="max-w-xl text-sm leading-relaxed text-slate-500 dark:text-slate-400">
                Run out of quota on one AI? Keep your workspace, tools, and saved apps intact: switch to another AI and reconnect immediately using your own login and{' '}
                <span className="font-mono font-medium text-slate-800 dark:text-slate-200">
                  OAuth 2.1 + PKCE
                </span>{' '}
                MCP authentication.
              </p>

              {errorMessage && (
                <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
                  {errorMessage}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-3 pt-1">
                <button
                  type="button"
                  disabled={authLoading}
                  onClick={() => void onSignIn()}
                  className="inline-flex min-h-[46px] items-center justify-center gap-2.5 rounded-xl bg-[#111827] px-6 py-3 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE] dark:hover:bg-[#6B56E6]"
                >
                  <McpAppIcon id="google" size="xs" />
                  <span>{authLoading ? 'Opening Google Sign-In...' : 'Launch your workspace'}</span>
                  <ArrowRight className="h-4 w-4" />
                </button>

                <a
                  href="#integrations"
                  className="inline-flex min-h-[46px] items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-5 py-3 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-[#111827] dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <span>Explore the MCP ecosystem</span>
                </a>
              </div>

              {/* Grounded factual summary row */}
              <div className="grid grid-cols-3 gap-4 border-t border-slate-200 pt-6 dark:border-slate-800">
                <div>
                  <div className="font-display text-2xl font-bold tabular-nums text-slate-900 dark:text-white">
                    $0
                  </div>
                  <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    Free for everyone
                  </div>
                </div>
                <div>
                  <div className="font-display text-2xl font-bold tabular-nums text-slate-900 dark:text-white">
                    16
                  </div>
                  <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    Built-in MCP servers
                  </div>
                </div>
                <div>
                  <div className="font-display text-2xl font-bold tabular-nums text-slate-900 dark:text-white">
                    PKCE
                  </div>
                  <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    OAuth 2.1 AI handoff
                  </div>
                </div>
              </div>
            </div>

            {/* Hero Right: Interactive Quota-Switch & Connected Apps Simulator */}
            <div className="lg:col-span-6">
              <div className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 shadow-[0_20px_50px_rgba(15,23,42,0.07)] dark:border-slate-800 dark:bg-[#111827]">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-4 dark:border-slate-800">
                  <div>
                    <div className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                      Interactive Quota-Switch Preview
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">
                      Select an AI client to see how Cortex rebinds over PKCE
                    </div>
                  </div>
                  <span className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 font-mono text-[11px] font-medium text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    <span>Free Tier Ready</span>
                  </span>
                </div>

                {/* Selectable AI Brains */}
                <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  {(
                    [
                      { id: 'gemini', label: 'Gemini' },
                      { id: 'gpt', label: 'ChatGPT' },
                      { id: 'claude', label: 'Claude' },
                      { id: 'universal', label: 'Any PKCE' },
                    ] as const
                  ).map((client) => {
                    const active = selectedClient === client.id;
                    return (
                      <button
                        key={client.id}
                        type="button"
                        onClick={() => setSelectedClient(client.id)}
                        className={`flex items-center gap-2 rounded-xl border p-2.5 text-left transition-colors cursor-pointer ${
                          active
                            ? 'border-[#7C68EE] bg-[#F5F3FF] text-slate-900 dark:border-[#7C68EE] dark:bg-[#7C68EE]/15 dark:text-white'
                            : 'border-slate-200 bg-slate-50/70 text-slate-600 hover:bg-slate-100 dark:border-slate-800 dark:bg-slate-900/50 dark:text-slate-300 dark:hover:bg-slate-800'
                        }`}
                      >
                        <McpAppIcon id={client.id} size="xs" />
                        <span className="truncate text-xs font-semibold">{client.label}</span>
                      </button>
                    );
                  })}
                </div>

                {/* Active Handoff Readout */}
                <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50/80 p-4 space-y-3 dark:border-slate-800 dark:bg-slate-950/60">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <McpAppIcon id={selectedClient} size="md" />
                      <div>
                        <div className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                          {activeClientDemo.name}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">
                          {activeClientDemo.subtitle}
                        </div>
                      </div>
                    </div>
                    <span className="font-mono text-[11px] text-[#6D5DF6] dark:text-[#A78BFA]">
                      S256 PKCE
                    </span>
                  </div>

                  <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                    {activeClientDemo.quotaNote}
                  </p>

                  <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-[11px] text-slate-700 dark:border-slate-800 dark:bg-[#0B0F17] dark:text-slate-300">
                    <div className="text-[10px] uppercase tracking-wider text-slate-400">
                      MCP Endpoint
                    </div>
                    <div className="mt-0.5 truncate">{endpointPreview}</div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                    <span className="truncate font-mono">{activeClientDemo.authFlow}</span>
                  </div>
                </div>

                {/* Connected Hub App Icon Matrix */}
                <div className="mt-4 space-y-2.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-700 dark:text-slate-200">
                      Connected MCP Hub Apps
                    </span>
                    <span className="font-mono text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                      16 active servers
                    </span>
                  </div>
                  <div className="grid grid-cols-4 gap-2 sm:grid-cols-8">
                    {LANDING_MCP_APPS.map((app) => (
                      <div
                        key={app.id}
                        title={`${app.name} — ${app.category}`}
                        className="flex flex-col items-center justify-center rounded-xl border border-slate-200/80 bg-slate-50/70 p-2 dark:border-slate-800 dark:bg-slate-900/50"
                      >
                        <McpAppIcon id={app.id} size="sm" />
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Capabilities Bento Grid */}
        <section
          id="capabilities"
          className="border-t border-slate-200/80 bg-white py-16 dark:border-slate-800/80 dark:bg-[#0D121D]"
        >
          <div className="mx-auto max-w-6xl px-4 sm:px-6">
            <div className="max-w-2xl space-y-2">
              <div className="font-mono text-xs font-medium text-[#6D5DF6] dark:text-[#A78BFA]">
                Why developers choose Cortex
              </div>
              <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-950 dark:text-white">
                Your tools stay connected. Your AI choice stays yours.
              </h2>
            </div>

            <div className="mt-10 grid grid-cols-1 gap-5 lg:grid-cols-12">
              <div className="rounded-2xl border border-slate-200 bg-[#F9FAFB] p-6 lg:col-span-7 dark:border-slate-800 dark:bg-[#111827]">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs font-semibold text-[#6D5DF6] dark:text-[#A78BFA]">
                    01. ZERO AI BRAIN PAYWALL
                  </span>
                  <RefreshCw className="h-4 w-4 text-[#7C68EE]" />
                </div>
                <h3 className="mt-3 font-display text-xl font-semibold text-slate-900 dark:text-white">
                  You bring the AI you have quota for—Cortex supplies the tools
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                  Most platforms charge you monthly just to rent an AI model wrapper. Cortex separates the execution harness from the AI brain. Connect Gemini, ChatGPT, Claude, Cursor, or any custom OpenAI-compatible provider for free, and switch whenever one hits its usage limit.
                </p>
                <div className="mt-5 flex flex-wrap items-center gap-3">
                  {(['gemini', 'gpt', 'claude', 'cursor', 'universal'] as const).map((client) => (
                    <div
                      key={client}
                      className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                    >
                      <McpAppIcon id={client} size="xs" />
                      <span className="capitalize">
                        {client === 'gpt' ? 'ChatGPT' : client === 'universal' ? 'Custom PKCE' : client}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="rounded-2xl border border-slate-200 bg-[#F9FAFB] p-6 lg:col-span-5 dark:border-slate-800 dark:bg-[#111827]">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs font-semibold text-[#6D5DF6] dark:text-[#A78BFA]">
                    02. PKCE AUTHENTICATION
                  </span>
                  <KeyRound className="h-4 w-4 text-[#7C68EE]" />
                </div>
                <h3 className="mt-3 font-display text-xl font-semibold text-slate-900 dark:text-white">
                  OAuth 2.1 + Dynamic Client Registration
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                  Every external AI host authenticates through your own Google login with RFC 7636 S256 PKCE verification. No hardcoded shared secrets, and every token is strictly bound to your account.
                </p>
              </div>

              <div className="rounded-2xl border border-slate-200 bg-[#F9FAFB] p-6 lg:col-span-5 dark:border-slate-800 dark:bg-[#111827]">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs font-semibold text-[#6D5DF6] dark:text-[#A78BFA]">
                    03. SHIP REAL APPS
                  </span>
                  <Code2 className="h-4 w-4 text-[#7C68EE]" />
                </div>
                <h3 className="mt-3 font-display text-xl font-semibold text-slate-900 dark:text-white">
                  GitHub PKCE push &amp; Vercel one-click deploy
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                  Save multi-file React/Vite apps inside your Cortex account, preview them live, push repositories to GitHub, and deploy directly to your own Vercel account.
                </p>
              </div>

              <div className="rounded-2xl border border-slate-200 bg-[#F9FAFB] p-6 lg:col-span-7 dark:border-slate-800 dark:bg-[#111827]">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs font-semibold text-[#6D5DF6] dark:text-[#A78BFA]">
                    04. SANDBOXED DEV TOOLKIT
                  </span>
                  <Terminal className="h-4 w-4 text-[#7C68EE]" />
                </div>
                <h3 className="mt-3 font-display text-xl font-semibold text-slate-900 dark:text-white">
                  Terminal, filesystem, browser QA, and shared memory graph
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                  When you sign in, Cortex opens directly into your MCP Hub homepage—giving any connected AI full read/write access to workspace files, syntax validation, headless browser DOM inspection, and cross-session memory.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* PKCE Quota Switch Flow */}
        <section id="pkce-switch" className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-12 lg:items-center">
            <div className="lg:col-span-5 space-y-3">
              <div className="font-mono text-xs font-medium text-[#6D5DF6] dark:text-[#A78BFA]">
                Seamless AI Continuity
              </div>
              <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-950 dark:text-white">
                Out of quota? Switch AIs in 3 steps without losing progress.
              </h2>
              <p className="text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                Your workspaces, GitHub/Vercel bindings, and 16 MCP servers live inside Cortex—not trapped inside a single AI chat provider.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 lg:col-span-7">
              {[
                {
                  step: 'Step 01',
                  title: 'Sign in with Google',
                  body: 'Unlock your personal Cortex MCP panel, saved apps, and 16 connected MCP servers for free.',
                  icon: <Lock className="h-4 w-4 text-[#7C68EE]" />,
                },
                {
                  step: 'Step 02',
                  title: 'Connect via PKCE',
                  body: 'Add your /api/mcp URL to Gemini, ChatGPT, or Claude and approve scopes via OAuth 2.1 PKCE.',
                  icon: <KeyRound className="h-4 w-4 text-[#7C68EE]" />,
                },
                {
                  step: 'Step 03',
                  title: 'Switch Anytime',
                  body: 'If your current AI runs out of quota, authorize a second AI host and continue the exact same project.',
                  icon: <Layers className="h-4 w-4 text-[#7C68EE]" />,
                },
              ].map((item) => (
                <div
                  key={item.step}
                  className="rounded-2xl border border-slate-200 bg-white p-5 space-y-2.5 dark:border-slate-800 dark:bg-[#111827]"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[11px] font-semibold text-[#6D5DF6] dark:text-[#A78BFA]">
                      {item.step}
                    </span>
                    {item.icon}
                  </div>
                  <div className="font-display text-sm font-semibold text-slate-900 dark:text-white">
                    {item.title}
                  </div>
                  <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                    {item.body}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Connected MCP Hub Apps Directory Preview */}
        <section
          id="integrations"
          className="border-t border-slate-200/80 bg-white py-16 dark:border-slate-800/80 dark:bg-[#0D121D]"
        >
          <div className="mx-auto max-w-6xl px-4 sm:px-6 space-y-8">
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div className="max-w-2xl space-y-2">
                <div className="font-mono text-xs font-medium text-[#6D5DF6] dark:text-[#A78BFA]">
                  Connected MCP Hub Catalog
                </div>
                <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-950 dark:text-white">
                  16 MCP apps ready the moment you sign in
                </h2>
              </div>

              <div className="flex flex-wrap gap-1.5 rounded-xl border border-slate-200 bg-slate-50 p-1 dark:border-slate-800 dark:bg-slate-900/60">
                {CATEGORIES.slice(0, 5).map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setSelectedCategory(cat)}
                    className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                      selectedCategory === cat
                        ? 'bg-white text-slate-900 shadow-2xs dark:bg-slate-800 dark:text-white'
                        : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                    }`}
                  >
                    {cat}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {visibleApps.map((app) => (
                <div
                  key={app.id}
                  className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-[#F9FAFB] p-4 dark:border-slate-800 dark:bg-[#111827]"
                >
                  <div>
                    <div className="flex items-center gap-3">
                      <McpAppIcon id={app.id} size="md" />
                      <div className="min-w-0">
                        <div className="truncate font-display text-sm font-semibold text-slate-900 dark:text-white">
                          {app.name}
                        </div>
                        <div className="truncate font-mono text-[11px] text-slate-500 dark:text-slate-400">
                          {app.category}
                        </div>
                      </div>
                    </div>
                    <p className="mt-3 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                      {app.summary}
                    </p>
                  </div>

                  <div className="mt-4 flex flex-wrap gap-1.5 border-t border-slate-200/80 pt-3 dark:border-slate-800">
                    {app.tools.map((tool) => (
                      <code
                        key={tool}
                        className="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10.5px] text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                      >
                        {tool}
                      </code>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Bottom Conversion Band */}
        <section className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
          <div className="rounded-2xl border border-slate-200 bg-white p-8 sm:p-10 dark:border-slate-800 dark:bg-[#111827]">
            <div className="flex flex-col items-start justify-between gap-6 lg:flex-row lg:items-center">
              <div className="max-w-2xl space-y-2">
                <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-950 dark:text-white">
                  Open your free Cortex MCP development panel
                </h2>
                <p className="text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                  Sign in with Google to access the MCP Hub homepage, connect your favorite AI agents with OAuth 2.1 + PKCE, and build or deploy anything without paying for an AI subscription.
                </p>
                <div className="flex flex-wrap items-center gap-4 pt-1 text-xs text-slate-500 dark:text-slate-400">
                  <span className="inline-flex items-center gap-1.5">
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                    <span>Free for everyone</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                    <span>16 MCP servers included</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                    <span>Instant PKCE AI switching</span>
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3 shrink-0">
                <a
                  href="/oauth/authorize"
                  className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-xs sm:text-sm font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <KeyRound className="h-4 w-4 text-[#7C68EE]" />
                  <span>OAuth 2.0 Center</span>
                </a>
                <button
                  type="button"
                  disabled={authLoading}
                  onClick={() => void onSignIn()}
                  className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-[#111827] px-5 py-2.5 text-xs sm:text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE] dark:hover:bg-[#6B56E6]"
                >
                  <LogIn className="h-4 w-4" />
                  <span>{authLoading ? 'Signing in...' : 'Sign in with Google'}</span>
                </button>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* Quiet Footer */}
      <footer className="border-t border-slate-200/80 py-8 dark:border-slate-800/80">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-4 text-xs text-slate-500 sm:px-6 dark:text-slate-400">
          <div className="flex items-center gap-2">
            <CortexLogoMark size={20} />
            <span className="font-display font-semibold text-slate-800 dark:text-slate-200">
              Cortex
            </span>
            <span>— Development Model Context Protocol Panel</span>
          </div>
          <div className="flex items-center gap-5">
            <a href="/.well-known/oauth-authorization-server/api/mcp" className="hover:underline">
              OAuth 2.1 Discovery
            </a>
            <a href="/oauth/authorize" className="hover:underline">
              PKCE Authorization
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
};
