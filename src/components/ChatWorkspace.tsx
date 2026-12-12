import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUp,
  Bookmark,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  Code2,
  Download,
  Eye,
  FileCode,
  FolderOpen,
  Globe,
  HelpCircle,
  Image as ImageIcon,
  KeyRound,
  Lightbulb,
  Link2,
  ListTodo,
  Menu,
  MoreHorizontal,
  Paperclip,
  RefreshCw,
  Server,
  Settings,
  Sparkles,
  Square,
  Terminal,
  X,
  XCircle,
} from 'lucide-react';
import { motion } from 'motion/react';
import type {
  AgentPresetId,
  MemoryEntry,
  PermissionPreset,
  PresetDefinition,
  SavedPrompt,
  SessionState,
  ToolCallRecord,
} from '../../shared/types.ts';
import { getCurrentIdToken } from '../lib/firebase.ts';
import { splitThinkingContent } from '../lib/thinking.ts';
import { CortexLogoMark, CortexOrb } from './CortexOrb.tsx';
import { MarkdownMessage } from './MarkdownMessage.tsx';
import { McpAppIcon } from './McpAppIcons.tsx';
import type { SidebarTab } from './Sidebar.tsx';
import { ThinkingBlock } from './ThinkingBlock.tsx';

interface PendingApprovalItem {
  approvalId: string;
  messageId: string;
  toolCall: ToolCallRecord;
}

interface ChatWorkspaceProps {
  session: SessionState;
  presets: PresetDefinition[];
  globalMemory: Record<string, MemoryEntry>;
  savedPrompts: SavedPrompt[];
  userName: string;
  isRunning: boolean;
  streamingContent: string;
  liveToolCalls: ToolCallRecord[];
  pendingApproval: PendingApprovalItem | null;
  errorMessage: string | null;
  connectedMcpCount: number;
  onOpenMobileMenu?: () => void;
  onUpdatePreset: (presetId: AgentPresetId) => Promise<void>;
  onUpdatePermission: (permission: PermissionPreset) => Promise<void>;
  onToggleTool: (toolName: string) => Promise<void>;
  onSendPrompt: (prompt: string, options?: { deeperResearch?: boolean }) => Promise<void>;
  onCancelRun: () => Promise<void>;
  onApproveTool: (approvalId: string, approved: boolean) => Promise<void>;
  onSaveFile: (path: string, content: string) => Promise<void>;
  onSavePrompt: (title: string, content: string) => void;
  onNavigateTab: (tab: SidebarTab) => void;
  onClearChat: () => void;
}

function ToolCallCard({
  toolCall,
  approvalId,
  onApprove,
}: {
  toolCall: ToolCallRecord;
  approvalId?: string;
  onApprove?: (approvalId: string, approved: boolean) => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(toolCall.status === 'pending_approval');

  const statusLabel =
    toolCall.status === 'pending_approval'
      ? 'Approval required'
      : toolCall.status === 'running'
        ? 'Running'
        : toolCall.status === 'completed'
          ? 'Completed'
          : toolCall.status === 'denied'
            ? 'Denied'
            : 'Error';

  const statusColor =
    toolCall.status === 'completed'
      ? 'text-emerald-600 dark:text-emerald-400'
      : toolCall.status === 'pending_approval'
        ? 'text-amber-600 dark:text-amber-400'
        : toolCall.status === 'running'
          ? 'text-[#6D5DF6] dark:text-[#A78BFA]'
          : 'text-rose-600 dark:text-rose-400';

  return (
    <motion.div
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.16 }}
      className="rounded-xl border border-slate-200/90 bg-slate-50/70 text-xs dark:border-slate-800 dark:bg-slate-900/60"
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-3 px-3.5 py-2 text-left cursor-pointer"
      >
        <div className="flex min-w-0 items-center gap-2">
          <Terminal className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span className="truncate font-mono font-medium text-slate-900 dark:text-slate-100">
            {toolCall.name}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2.5 tabular-nums">
          <span
            className={`inline-flex items-center gap-1 font-medium ${statusColor} ${
              toolCall.status === 'running' ? 'cortex-shimmer-text' : ''
            }`}
          >
            {toolCall.status === 'completed' && <CheckCircle2 className="h-3 w-3" />}
            {toolCall.status === 'pending_approval' && <AlertTriangle className="h-3 w-3" />}
            {(toolCall.status === 'error' || toolCall.status === 'denied') && (
              <XCircle className="h-3 w-3" />
            )}
            <span>{statusLabel}</span>
          </span>
          {toolCall.durationMs !== undefined && (
            <span className="font-mono text-slate-400">{toolCall.durationMs}ms</span>
          )}
        </div>
      </button>

      {toolCall.status === 'pending_approval' && approvalId && onApprove && (
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-amber-200 bg-amber-50/80 px-3.5 py-2.5 dark:border-amber-900/50 dark:bg-amber-950/30">
          <span className="text-xs font-medium text-amber-900 dark:text-amber-200">
            Write policy paused execution for confirmation
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void onApprove(approvalId, false)}
              className="min-h-[38px] sm:min-h-0 rounded-lg border border-slate-300 bg-white px-3 sm:px-2.5 py-1.5 sm:py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
            >
              Deny
            </button>
            <button
              type="button"
              onClick={() => void onApprove(approvalId, true)}
              className="min-h-[38px] sm:min-h-0 rounded-lg bg-[#111827] px-3 sm:px-2.5 py-1.5 sm:py-1 text-xs font-medium text-white hover:bg-slate-800 cursor-pointer dark:bg-[#7C68EE]"
            >
              Approve
            </button>
          </div>
        </div>
      )}

      {expanded && (
        <div className="space-y-2 border-t border-slate-200 px-3.5 py-2.5 dark:border-slate-800">
          <div>
            <div className="mb-1 text-[11px] font-medium text-slate-500">Arguments</div>
            <pre className="max-h-36 overflow-auto rounded-lg bg-white p-2.5 font-mono text-[11px] text-slate-800 dark:bg-slate-950 dark:text-slate-200">
              {JSON.stringify(toolCall.args, null, 2)}
            </pre>
          </div>
          {(toolCall.result || toolCall.error) && (
            <div>
              <div className="mb-1 text-[11px] font-medium text-slate-500">
                {toolCall.error ? 'Error' : 'Output'}
              </div>
              <pre className="max-h-48 overflow-auto rounded-lg bg-white p-2.5 font-mono text-[11px] text-slate-800 whitespace-pre-wrap break-words dark:bg-slate-950 dark:text-slate-200">
                {toolCall.error ?? toolCall.result}
              </pre>
            </div>
          )}
          {(() => {
            if (!toolCall.result) return null;
            try {
              const parsed = JSON.parse(toolCall.result) as {
                sources?: Array<{ title?: string; url?: string }>;
              };
              if (!Array.isArray(parsed.sources) || parsed.sources.length === 0) return null;
              return (
                <div>
                  <div className="mb-1 text-[11px] font-medium text-slate-500">Sources</div>
                  <div className="flex flex-wrap gap-2">
                    {parsed.sources.slice(0, 6).map((s, idx) =>
                      s.url ? (
                        <a
                          key={`${s.url}-${idx}`}
                          href={s.url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] text-[#5B47E0] hover:underline dark:border-slate-700 dark:bg-slate-950 dark:text-[#A78BFA]"
                        >
                          <Globe className="h-3 w-3 shrink-0" />
                          <span className="max-w-[200px] truncate">{s.title || s.url}</span>
                        </a>
                      ) : null,
                    )}
                  </div>
                </div>
              );
            } catch {
              return null;
            }
          })()}
        </div>
      )}
    </motion.div>
  );
}

export const ChatWorkspace: React.FC<ChatWorkspaceProps> = ({
  session,
  presets,
  globalMemory,
  savedPrompts,
  userName,
  isRunning,
  streamingContent,
  liveToolCalls,
  pendingApproval,
  errorMessage,
  connectedMcpCount,
  onOpenMobileMenu,
  onUpdatePreset,
  onUpdatePermission,
  onToggleTool,
  onSendPrompt,
  onCancelRun,
  onApproveTool,
  onSaveFile,
  onSavePrompt,
  onNavigateTab,
  onClearChat,
}) => {
  const [prompt, setPrompt] = useState('');
  const [deeperResearch, setDeeperResearch] = useState(false);
  const [presetMenuOpen, setPresetMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [promptsMenuOpen, setPromptsMenuOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<'files' | 'preview' | 'memory'>('files');
  const [previewHtml, setPreviewHtml] = useState('');
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [attachedNotice, setAttachedNotice] = useState<string | null>(null);
  const [mcpPopupVisible, setMcpPopupVisible] = useState(true);
  const [byokExpanded, setByokExpanded] = useState(false);
  const [byokProvider, setByokProvider] = useState<'gemini' | 'openai' | 'claude' | 'custom'>('gemini');
  const [byokVault, setByokVault] = useState<{
    activeProvider: string;
    providers: Record<
      string,
      { provider: string; label: string; configured: boolean; model: string; keyHint?: string; baseUrl?: string }
    >;
  } | null>(null);
  const [byokKeys, setByokKeys] = useState<Record<string, string>>({});
  const [byokModels, setByokModels] = useState<Record<string, string>>({
    gemini: 'gemini-2.5-flash',
    openai: 'gpt-4o',
    claude: 'claude-sonnet-4-20250514',
    custom: '',
  });
  const [byokBaseUrls, setByokBaseUrls] = useState<Record<string, string>>({});
  const [byokSaving, setByokSaving] = useState(false);
  const [byokTesting, setByokTesting] = useState(false);
  const [byokStatus, setByokStatus] = useState<{ ok: boolean; message: string } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollEndRef = useRef<HTMLDivElement>(null);

  const filePaths = useMemo(() => Object.keys(session.files).sort(), [session.files]);
  const globalMemoryCount = Object.keys(globalMemory).length;
  const sessionMemoryCount = Object.keys(session.memory).length;
  const googleSearchDisabled = session.disabledTools.includes('google_search');
  const activePreset = presets.find((p) => p.id === session.presetId) ?? presets[0];

  const liveParsed = useMemo(() => splitThinkingContent(streamingContent), [streamingContent]);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [session.messages.length, liveToolCalls.length, streamingContent]);

  const refreshPreview = async () => {
    setLoadingPreview(true);
    try {
      const res = await fetch(`/api/sessions/${session.id}/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: session.files }),
      });
      const data = (await res.json()) as { html?: string };
      setPreviewHtml(data.html ?? '');
    } finally {
      setLoadingPreview(false);
    }
  };

  useEffect(() => {
    if (inspectorOpen && inspectorTab === 'preview') {
      void refreshPreview();
    }
  }, [inspectorOpen, inspectorTab, session.files]);

  useEffect(() => {
    if (!byokExpanded || byokVault) return;
    let active = true;
    void (async () => {
      try {
        const token = await getCurrentIdToken();
        const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
        const res = await fetch('/api/ai/vault', { headers });
        if (!res.ok || !active) return;
        const data = (await res.json()) as {
          activeProvider?: string;
          providers?: Record<
            string,
            { provider: string; label: string; configured: boolean; model: string; keyHint?: string; baseUrl?: string }
          >;
        };
        if (data.providers) {
          setByokVault({
            activeProvider: data.activeProvider || 'gemini',
            providers: data.providers,
          });
          setByokModels((prev) => ({
            ...prev,
            gemini: data.providers?.gemini?.model || prev.gemini,
            openai: data.providers?.openai?.model || prev.openai,
            claude: data.providers?.claude?.model || prev.claude,
            custom: data.providers?.custom?.model || prev.custom,
          }));
          setByokBaseUrls((prev) => ({
            ...prev,
            custom: data.providers?.custom?.baseUrl || prev.custom || '',
            openai: data.providers?.openai?.baseUrl || prev.openai || '',
          }));
        }
      } catch {
        // Non-blocking vault prefetch
      }
    })();
    return () => {
      active = false;
    };
  }, [byokExpanded, byokVault]);

  const handleSaveByokKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (byokSaving) return;
    setByokSaving(true);
    setByokStatus(null);
    try {
      const token = await getCurrentIdToken();
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      };
      const res = await fetch('/api/ai/vault', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          activeProvider: byokProvider,
          entries: {
            [byokProvider]: {
              apiKey: byokKeys[byokProvider] !== undefined ? byokKeys[byokProvider] : undefined,
              model: byokModels[byokProvider],
              baseUrl: byokBaseUrls[byokProvider],
            },
          },
        }),
      });
      const data = await res.json();
      if (res.ok) {
        setByokVault({ activeProvider: data.activeProvider, providers: data.providers });
        setByokKeys((prev) => ({ ...prev, [byokProvider]: '' }));
        setByokStatus({ ok: true, message: `${byokProvider.toUpperCase()} API key saved to Vault.` });
      } else {
        setByokStatus({ ok: false, message: data.error || 'Failed to save API key.' });
      }
    } catch (err) {
      setByokStatus({ ok: false, message: err instanceof Error ? err.message : 'Network error' });
    } finally {
      setByokSaving(false);
    }
  };

  const handleTestByokKey = async () => {
    if (byokTesting) return;
    const keyDraft = byokKeys[byokProvider]?.trim();
    const configured = byokVault?.providers?.[byokProvider]?.configured;
    if (!keyDraft && !configured) {
      setByokStatus({ ok: false, message: 'Enter an API key first to test it.' });
      return;
    }
    setByokTesting(true);
    setByokStatus(null);
    try {
      const token = await getCurrentIdToken();
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      };
      const res = await fetch('/api/ai/vault/test', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          provider: byokProvider,
          apiKey: keyDraft || 'STORED_SECRET_PLACEHOLDER',
          model: byokModels[byokProvider],
          baseUrl: byokBaseUrls[byokProvider],
        }),
      });
      const data = await res.json();
      setByokStatus({
        ok: Boolean(data.ok),
        message: data.message || data.error || 'Connection check finished.',
      });
    } catch (err) {
      setByokStatus({ ok: false, message: err instanceof Error ? err.message : 'Connection test failed.' });
    } finally {
      setByokTesting(false);
    }
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed || isRunning) return;
    setPrompt('');
    setPromptsMenuOpen(false);
    await onSendPrompt(trimmed, { deeperResearch });
  };

  const handleFileAttach = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;
    const names: string[] = [];
    for (const file of Array.from(fileList)) {
      const content = await file.text();
      await onSaveFile(file.name, content);
      names.push(file.name);
    }
    setAttachedNotice(`Added to workspace: ${names.join(', ')}`);
    setTimeout(() => setAttachedNotice(null), 3500);
    e.target.value = '';
  };

  const handleCopyLink = async () => {
    await navigator.clipboard.writeText(window.location.href);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 1600);
  };

  const handleExportChat = () => {
    const lines = [
      `# ${session.title}`,
      `Preset: ${session.presetId} | Model: ${session.model}`,
      '',
      ...session.messages.map(
        (m) => `## ${m.role === 'user' ? 'User' : 'Cortex'} (Turn ${m.turnNumber})\n\n${m.content}\n`,
      ),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${session.title.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'cortex-chat'}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const renderComposer = (compact = false) => (
    <div className="w-full max-w-[680px] mx-auto">
      <div className="cortex-glow-border">
        <form
          onSubmit={handleSubmit}
          className="rounded-[15px] bg-white p-3 sm:p-3.5 dark:bg-[#111827]"
        >
          <textarea
            rows={compact ? 2 : 3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            placeholder="Ask me anything..."
            className="w-full resize-none bg-transparent px-1 text-base sm:text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none dark:text-slate-100"
          />

          <div className="mt-2 flex items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setDeeperResearch((v) => !v)}
                className={`inline-flex min-h-[38px] sm:min-h-0 items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                  deeperResearch
                    ? 'border-[#C4B5FD] bg-[#F3F0FF] text-[#6D5DF6] dark:border-[#7C68EE] dark:bg-[#1E1938] dark:text-[#C4B5FD]'
                    : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
                }`}
                title="Enable multi-step research with Google Search, URL Context, and Workspace grounding"
              >
                <Sparkles className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden sm:inline">Deeper Research</span>
                <span className="sm:hidden">Research</span>
              </button>

              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="flex h-[38px] w-[38px] sm:h-auto sm:w-auto items-center justify-center rounded-lg border border-slate-200 p-1.5 text-slate-500 hover:bg-slate-50 hover:text-slate-900 cursor-pointer dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800"
                title="Upload file to workspace"
              >
                <ImageIcon className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
              </button>

              <button
                type="button"
                onClick={() => onNavigateTab('library')}
                className="flex h-[38px] w-[38px] sm:h-auto sm:w-auto items-center justify-center rounded-lg border border-slate-200 p-1.5 text-slate-500 hover:bg-slate-50 hover:text-slate-900 cursor-pointer dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800"
                title={`Manage AI Memory (${globalMemoryCount + sessionMemoryCount} active)`}
              >
                <Lightbulb className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => onNavigateTab('terminal')}
                className="hidden sm:inline-flex rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 cursor-pointer dark:text-slate-400 dark:hover:bg-slate-800"
                title="Open sandbox terminal"
              >
                <Terminal className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={() => onNavigateTab('explore')}
                className="hidden sm:inline-flex rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 cursor-pointer dark:text-slate-400 dark:hover:bg-slate-800"
                title="Harness plugins & tools"
              >
                <Settings className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={() => void onToggleTool('google_search')}
                className={`flex h-[38px] w-[38px] sm:h-auto sm:w-auto items-center justify-center rounded-lg p-1.5 transition-colors cursor-pointer ${
                  googleSearchDisabled
                    ? 'text-slate-300 dark:text-slate-600'
                    : 'text-[#6D5DF6] hover:bg-slate-100 dark:text-[#A78BFA] dark:hover:bg-slate-800'
                }`}
                title={
                  googleSearchDisabled
                    ? 'Google Search disabled (click to enable)'
                    : 'Google Search grounding enabled (click to disable)'
                }
              >
                <Globe className="h-4 w-4" />
              </button>

              {isRunning ? (
                <button
                  type="button"
                  onClick={() => void onCancelRun()}
                  className="flex h-10 w-10 sm:h-8 sm:w-8 items-center justify-center rounded-full bg-rose-600 text-white hover:bg-rose-500 cursor-pointer"
                  title="Stop execution"
                >
                  <Square className="h-3.5 w-3.5" />
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!prompt.trim()}
                  className="flex h-10 w-10 sm:h-8 sm:w-8 items-center justify-center rounded-full bg-gradient-to-br from-[#A78BFA] to-[#7C68EE] text-white shadow-xs transition-opacity hover:opacity-95 disabled:opacity-40 cursor-pointer"
                  title="Send message"
                >
                  <ArrowUp className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>
        </form>
      </div>

      {/* Saved prompts + Attach file bar */}
      <div className="relative mt-2.5 flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-slate-500 dark:text-slate-400">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setPromptsMenuOpen((v) => !v)}
            className="inline-flex min-h-[36px] sm:min-h-0 items-center gap-1.5 font-medium text-slate-600 hover:text-slate-900 cursor-pointer dark:text-slate-300 dark:hover:text-white"
          >
            <Bookmark className="h-3.5 w-3.5 text-[#8B7BF7]" />
            <span>Saved prompts</span>
          </button>
          {prompt.trim().length > 0 && (
            <button
              type="button"
              onClick={() => {
                onSavePrompt(prompt.trim().slice(0, 32), prompt.trim());
                setAttachedNotice('Saved prompt to Library');
                setTimeout(() => setAttachedNotice(null), 2200);
              }}
              className="text-[11px] text-[#6D5DF6] hover:underline cursor-pointer dark:text-[#A78BFA]"
            >
              Save current
            </button>
          )}
        </div>

        <div className="flex items-center gap-2 sm:gap-3">
          {attachedNotice && (
            <span className="max-w-[160px] truncate text-[11px] text-emerald-600 dark:text-emerald-400">
              {attachedNotice}
            </span>
          )}
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex min-h-[36px] sm:min-h-0 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
          >
            <Paperclip className="h-3.5 w-3.5" />
            <span>Attach file</span>
          </button>
        </div>

        {promptsMenuOpen && (
          <div className="absolute left-0 top-9 z-30 w-[min(20rem,calc(100vw-2rem))] rounded-xl border border-slate-200 bg-white p-2 shadow-lg dark:border-slate-800 dark:bg-[#111827]">
            <div className="flex items-center justify-between px-2 py-1 text-[11px] font-semibold text-slate-500">
              <span>Saved Prompts</span>
              <button
                type="button"
                onClick={() => onNavigateTab('library')}
                className="text-[#6D5DF6] hover:underline cursor-pointer"
              >
                Manage
              </button>
            </div>
            {savedPrompts.length === 0 ? (
              <p className="px-2 py-3 text-xs text-slate-400">
                No saved prompts yet. Type a prompt and click &ldquo;Save current&rdquo; or add one in Library.
              </p>
            ) : (
              <div className="mt-1 max-h-48 space-y-1 overflow-y-auto">
                {savedPrompts.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      setPrompt(p.content);
                      setPromptsMenuOpen(false);
                    }}
                    className="w-full rounded-lg px-2.5 py-2 text-left text-xs hover:bg-slate-50 cursor-pointer dark:hover:bg-slate-800"
                  >
                    <div className="font-medium text-slate-900 dark:text-slate-100">{p.title}</div>
                    <div className="mt-0.5 truncate text-[11px] text-slate-400">{p.content}</div>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <input
        ref={fileInputRef}
        type="file"
        multiple
        onChange={(e) => void handleFileAttach(e)}
        className="hidden"
      />
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-white dark:bg-[#0B0F17]">
      {/* Top Bar */}
      <div className="relative flex h-13 sm:h-14 shrink-0 items-center justify-between border-b border-slate-100 px-2.5 sm:px-5 pt-safe dark:border-slate-800/80">
        <div className="relative flex min-w-0 items-center gap-1.5 sm:gap-3">
          {onOpenMobileMenu && (
            <button
              type="button"
              onClick={onOpenMobileMenu}
              aria-label="Open navigation drawer"
              className="flex md:hidden h-11 w-11 shrink-0 items-center justify-center rounded-xl text-slate-600 hover:bg-slate-100 cursor-pointer dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <Menu className="h-5 w-5" />
            </button>
          )}

          <button
            type="button"
            onClick={() => setPresetMenuOpen((v) => !v)}
            className="inline-flex min-h-[40px] sm:min-h-0 min-w-0 items-center gap-1.5 sm:gap-2 rounded-xl border border-slate-200/80 bg-white px-2.5 py-1.5 text-sm font-medium text-slate-900 hover:bg-slate-50 cursor-pointer dark:border-slate-800 dark:bg-[#111827] dark:text-slate-100"
          >
            <CortexLogoMark size={20} />
            <span className="shrink-0">Cortex</span>
            <span className="max-w-[96px] sm:max-w-none truncate text-xs text-slate-400">
              · {activePreset?.name}
            </span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          </button>

          {presetMenuOpen && (
            <div className="absolute left-0 top-12 z-30 w-[min(18rem,calc(100vw-1.5rem))] rounded-xl border border-slate-200 bg-white p-1.5 shadow-lg dark:border-slate-800 dark:bg-[#111827]">
              {presets.map((p) => {
                const selected = p.id === session.presetId;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      setPresetMenuOpen(false);
                      void onUpdatePreset(p.id);
                    }}
                    className={`flex min-h-[44px] sm:min-h-0 w-full items-start justify-between rounded-lg px-3 py-2 text-left text-xs cursor-pointer ${
                      selected
                        ? 'bg-[#F3F0FF] text-[#5B47E0] dark:bg-slate-800 dark:text-white'
                        : 'text-slate-700 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800/60'
                    }`}
                  >
                    <div>
                      <div className="font-semibold">{p.name}</div>
                      <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                        {p.tagline}
                      </div>
                    </div>
                    {selected && <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="relative flex shrink-0 items-center gap-1 sm:gap-2">
          <button
            type="button"
            onClick={() => setMoreMenuOpen((v) => !v)}
            className="flex h-10 w-10 sm:h-auto sm:w-auto items-center justify-center rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-900 cursor-pointer dark:text-slate-400 dark:hover:bg-slate-800"
            title="Permission policy & session options"
          >
            <MoreHorizontal className="h-4 w-4" />
          </button>

          {moreMenuOpen && (
            <div className="absolute right-0 sm:right-28 top-12 z-30 w-[min(17rem,calc(100vw-1.5rem))] rounded-xl border border-slate-200 bg-white p-3 shadow-lg dark:border-slate-800 dark:bg-[#111827]">
              <div className="text-[11px] font-semibold text-slate-500">Tool Permission Policy</div>
              <div className="mt-2 space-y-1">
                {(
                  [
                    { id: 'auto', label: 'Auto-Approve All Tools' },
                    { id: 'ask-writes', label: 'Ask Before Write / Exec' },
                    { id: 'read-only', label: 'Read-Only Sandbox' },
                  ] as Array<{ id: PermissionPreset; label: string }>
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void onUpdatePermission(opt.id);
                    }}
                    className={`flex min-h-[40px] sm:min-h-0 w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs cursor-pointer ${
                      session.permissionPreset === opt.id
                        ? 'bg-[#F3F0FF] font-medium text-[#5B47E0] dark:bg-slate-800 dark:text-white'
                        : 'text-slate-700 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800/50'
                    }`}
                  >
                    <span>{opt.label}</span>
                    {session.permissionPreset === opt.id && <Check className="h-3.5 w-3.5" />}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => {
                  setMoreMenuOpen(false);
                  handleExportChat();
                }}
                className="mt-2.5 flex sm:hidden min-h-[40px] w-full items-center justify-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:text-slate-200"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Export chat</span>
              </button>
              {session.messages.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    onClearChat();
                  }}
                  className="mt-2.5 min-h-[40px] sm:min-h-0 w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-rose-600 hover:bg-rose-50 cursor-pointer dark:border-slate-700 dark:hover:bg-rose-950/30"
                >
                  Clear conversation
                </button>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={() => void handleCopyLink()}
            className="hidden sm:inline-flex rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-900 cursor-pointer dark:text-slate-400 dark:hover:bg-slate-800"
            title="Copy app URL"
          >
            {copiedLink ? <Check className="h-4 w-4 text-emerald-600" /> : <Link2 className="h-4 w-4" />}
          </button>

          <button
            type="button"
            onClick={handleExportChat}
            className="hidden sm:inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
          >
            <Download className="h-3.5 w-3.5" />
            <span>Export chat</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setMcpPopupVisible((v) => !v);
            }}
            className={`inline-flex min-h-[40px] sm:min-h-0 items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-medium cursor-pointer ${
              mcpPopupVisible
                ? 'border-[#C4B5FD] bg-[#F3F0FF] text-[#5B47E0] dark:border-[#7C68EE] dark:bg-[#1E1938] dark:text-[#C4B5FD]'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200'
            }`}
            title="Manage MCPs & BYOK API keys right from Chat"
          >
            <KeyRound className="h-3.5 w-3.5 text-[#7C68EE]" />
            <span className="hidden sm:inline whitespace-nowrap">MCP · BYOK</span>
          </button>

          <button
            type="button"
            onClick={() => setInspectorOpen((v) => !v)}
            className="min-h-[40px] sm:min-h-0 rounded-xl bg-[#111827] px-3 sm:px-3.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 cursor-pointer dark:bg-[#7C68EE] dark:hover:bg-[#6B56E6]"
          >
            {inspectorOpen ? 'Close' : 'Inspector'}
          </button>
        </div>
      </div>

      {/* Main Body + Optional Inspector Drawer */}
      <div className="flex min-h-0 flex-1">
        <div className="relative flex min-h-0 flex-1 flex-col">
          {/* Non-interrupting MCP & BYOK Popup Overlay (never pauses AI streaming or steals focus) */}
          {mcpPopupVisible && (
            <div
              role="region"
              aria-label="MCP and BYOK quick manager"
              className="pointer-events-auto mx-3 mt-2.5 shrink-0 sm:mx-0 sm:mt-0 sm:absolute sm:right-5 sm:top-3 z-20 sm:w-[22.5rem] rounded-2xl border border-slate-200/90 bg-white/95 p-3.5 shadow-lg backdrop-blur-xs dark:border-slate-700/80 dark:bg-[#111827]/95"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <McpAppIcon id="cortex-backend" size="xs" />
                  <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    MCP &amp; BYOK Workspace
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setMcpPopupVisible(false)}
                  aria-label="Dismiss MCP and BYOK popup"
                  className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 cursor-pointer dark:hover:bg-slate-800 dark:hover:text-slate-200"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                You can also manage the MCPs and connection of development directly from here in the application.{' '}
                <span className="font-mono font-semibold text-[#6D5DF6] dark:text-[#A78BFA]">
                  BYOK
                </span>
                .
              </p>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setByokExpanded((v) => !v);
                    setByokStatus(null);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#111827] px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-slate-800 cursor-pointer dark:bg-[#7C68EE] dark:hover:bg-[#6B56E6]"
                >
                  <KeyRound className="h-3 w-3" />
                  <span>{byokExpanded ? 'Hide API Key Form' : 'Add an API Key'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onNavigateTab('mcp')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <Server className="h-3 w-3 text-[#7C68EE]" />
                  <span>Manage MCPs ({connectedMcpCount}/16)</span>
                </button>
              </div>

              {byokExpanded && (
                <form
                  onSubmit={(e) => void handleSaveByokKey(e)}
                  className="mt-3 space-y-2.5 border-t border-slate-200 pt-3 dark:border-slate-800"
                >
                  <div className="grid grid-cols-4 gap-1">
                    {(['gemini', 'openai', 'claude', 'custom'] as const).map((prov) => {
                      const active = byokProvider === prov;
                      const configured = byokVault?.providers?.[prov]?.configured;
                      return (
                        <button
                          key={prov}
                          type="button"
                          onClick={() => {
                            setByokProvider(prov);
                            setByokStatus(null);
                          }}
                          className={`flex items-center justify-center gap-1 rounded-md border px-1.5 py-1 text-[11px] font-medium capitalize cursor-pointer ${
                            active
                              ? 'border-[#7C68EE] bg-[#F3F0FF] text-[#5B47E0] dark:bg-[#1E1938] dark:text-[#C4B5FD]'
                              : 'border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
                          }`}
                        >
                          {configured && (
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
                          )}
                          <span>{prov === 'openai' ? 'GPT' : prov}</span>
                        </button>
                      );
                    })}
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300">
                      API Key ({byokProvider.toUpperCase()})
                    </label>
                    <input
                      type="password"
                      value={byokKeys[byokProvider] || ''}
                      onChange={(e) =>
                        setByokKeys((prev) => ({ ...prev, [byokProvider]: e.target.value }))
                      }
                      placeholder={
                        byokVault?.providers?.[byokProvider]?.configured
                          ? `Saved (${byokVault.providers[byokProvider].keyHint || '****'}) — paste to update`
                          : 'Paste your API key (stored in server Vault)...'
                      }
                      className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                    />
                  </div>

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300">
                        Model
                      </label>
                      <input
                        type="text"
                        value={byokModels[byokProvider] || ''}
                        onChange={(e) =>
                          setByokModels((prev) => ({ ...prev, [byokProvider]: e.target.value }))
                        }
                        placeholder="e.g. gpt-4o"
                        className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1 font-mono text-[11px] text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300">
                        Base URL (optional)
                      </label>
                      <input
                        type="text"
                        value={byokBaseUrls[byokProvider] || ''}
                        onChange={(e) =>
                          setByokBaseUrls((prev) => ({ ...prev, [byokProvider]: e.target.value }))
                        }
                        placeholder="https://api..."
                        className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1 font-mono text-[11px] text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                      />
                    </div>
                  </div>

                  {byokStatus && (
                    <div
                      className={`rounded-lg border px-2.5 py-1.5 text-[11px] ${
                        byokStatus.ok
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-200'
                          : 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200'
                      }`}
                    >
                      {byokStatus.message}
                    </div>
                  )}

                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => void handleTestByokKey()}
                      disabled={byokTesting || byokSaving}
                      className="rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      {byokTesting ? 'Testing...' : 'Test Key'}
                    </button>
                    <button
                      type="submit"
                      disabled={byokSaving || byokTesting}
                      className="rounded-lg bg-[#7C68EE] px-3 py-1 text-[11px] font-medium text-white hover:bg-[#6B56E6] disabled:opacity-50 cursor-pointer"
                    >
                      {byokSaving ? 'Saving...' : 'Save Key'}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}
          {(session.plan.active || session.todos.length > 0) && (
            <div className="border-b border-slate-100 bg-slate-50/60 px-6 py-2.5 dark:border-slate-800 dark:bg-[#111827]">
              <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600 dark:text-slate-300">
                {session.plan.active && (
                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                    Plan: {session.plan.title}
                  </span>
                )}
                {session.todos.length > 0 && (
                  <span className="inline-flex items-center gap-1 font-medium text-slate-900 dark:text-slate-100">
                    <ListTodo className="h-3.5 w-3.5 text-[#7C68EE]" />
                    Tasks ({session.todos.filter((t) => t.status === 'completed').length}/
                    {session.todos.length})
                  </span>
                )}
                {session.todos.map((t) => (
                  <span
                    key={t.id}
                    className={
                      t.status === 'completed'
                        ? 'line-through text-slate-400'
                        : t.status === 'in_progress'
                          ? 'font-medium text-[#6D5DF6] dark:text-[#A78BFA]'
                          : ''
                    }
                  >
                    {t.content}
                  </span>
                ))}
              </div>
            </div>
          )}

          {session.messages.length === 0 && !isRunning ? (
            <div className="flex flex-1 flex-col justify-between overflow-y-auto px-4 py-5 sm:px-6 sm:py-8">
              <motion.div
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.28 }}
                className="my-auto flex flex-col items-center space-y-5 sm:space-y-6"
              >
                <div className="flex flex-col items-center text-center">
                  <CortexOrb />
                  <p className="cortex-text-glow mt-3.5 sm:mt-4 font-display text-lg sm:text-xl font-medium text-[#8B7BF7]">
                    {userName ? `Hello, ${userName}` : 'Cortex Agent Harness'}
                  </p>
                  <h1 className="mt-1 font-display text-2xl sm:text-3xl font-semibold tracking-tight text-slate-900 text-balance dark:text-white">
                    How can I assist you today?
                  </h1>
                </div>

                {renderComposer(false)}

                {/* 3 Functional Workspace Cards */}
                <div className="grid w-full max-w-[680px] grid-cols-1 gap-2.5 sm:gap-3 pt-1 sm:pt-2 sm:grid-cols-3">
                  <button
                    type="button"
                    onClick={() => onNavigateTab('mcp')}
                    className="rounded-2xl border border-slate-200/80 bg-white p-3.5 sm:p-4 text-left transition-all hover:-translate-y-0.5 hover:border-[#C4B5FD] cursor-pointer dark:border-slate-800 dark:bg-[#111827]"
                  >
                    <Server className="h-4 w-4 text-[#7C68EE]" />
                    <div className="mt-2.5 sm:mt-3 text-sm font-semibold text-slate-900 dark:text-slate-100">
                      MCP Hub &amp; Apps
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                      16 MCP servers ({connectedMcpCount} connected) + external AI account tokens.
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => onNavigateTab('terminal')}
                    className="rounded-2xl border border-slate-200/80 bg-white p-3.5 sm:p-4 text-left transition-all hover:-translate-y-0.5 hover:border-[#C4B5FD] cursor-pointer dark:border-slate-800 dark:bg-[#111827]"
                  >
                    <Terminal className="h-4 w-4 text-[#7C68EE]" />
                    <div className="mt-2.5 sm:mt-3 text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Sandbox Terminal
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                      Execute POSIX commands, Node/TypeScript code, and esbuild checks ({filePaths.length} files).
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => onNavigateTab('library')}
                    className="rounded-2xl border border-slate-200/80 bg-white p-3.5 sm:p-4 text-left transition-all hover:-translate-y-0.5 hover:border-[#C4B5FD] cursor-pointer dark:border-slate-800 dark:bg-[#111827]"
                  >
                    <Brain className="h-4 w-4 text-[#7C68EE]" />
                    <div className="mt-2.5 sm:mt-3 text-sm font-semibold text-slate-900 dark:text-slate-100">
                      AI Memory
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                      Manage persistent context injected across sessions ({globalMemoryCount + sessionMemoryCount} stored).
                    </p>
                  </button>
                </div>
              </motion.div>

              <div className="relative flex items-center justify-between gap-2 pt-5 text-xs text-slate-400">
                <span className="truncate tabular-nums">
                  {globalMemoryCount} memories · {filePaths.length} files · {connectedMcpCount}/16 MCPs · {session.plugins.length} plugins
                </span>
                <button
                  type="button"
                  onClick={() => setHelpOpen((v) => !v)}
                  className="flex h-9 w-9 sm:h-auto sm:w-auto shrink-0 items-center justify-center rounded-full border border-slate-200 p-1.5 text-slate-500 hover:bg-slate-50 cursor-pointer dark:border-slate-800 dark:text-slate-400"
                  title="Shortcuts & Deployment info"
                >
                  <HelpCircle className="h-4 w-4" />
                </button>

                {helpOpen && (
                  <div className="absolute right-0 bottom-11 z-30 w-[min(18rem,calc(100vw-2rem))] rounded-xl border border-slate-200 bg-white p-4 text-xs text-slate-600 shadow-lg dark:border-slate-800 dark:bg-[#111827] dark:text-slate-300">
                    <div className="font-semibold text-slate-900 dark:text-white">Cortex Harness</div>
                    <p className="mt-1.5 leading-relaxed">
                      Press <kbd className="rounded border px-1 font-mono text-[10px]">⌘K</kbd> to search chats.
                      Open <span className="font-medium">MCP Hub</span> to sign in with Google, mint external AI auth tokens, and save apps to your account.
                    </p>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <>
              <div className="flex-1 overflow-y-auto px-3.5 py-4 sm:px-6 sm:py-6">
                <div className="mx-auto max-w-[680px] space-y-5 sm:space-y-6">
                  {session.messages.map((msg) => {
                    const fallbackParsed =
                      msg.role === 'assistant' && !msg.thinking
                        ? splitThinkingContent(msg.content)
                        : null;
                    const thinkingText = msg.thinking || fallbackParsed?.thinking || '';
                    const answerText = fallbackParsed ? fallbackParsed.answer : msg.content;

                    return (
                      <motion.div
                        key={msg.id}
                        initial={{ opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.2 }}
                        className="space-y-2.5"
                      >
                        <div className="flex items-center gap-2 text-xs text-slate-400">
                          <span className="font-semibold text-slate-900 dark:text-slate-100">
                            {msg.role === 'user' ? userName || 'You' : 'Cortex'}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">Turn {msg.turnNumber}</span>
                          {msg.durationMs !== undefined && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono tabular-nums">
                                {(msg.durationMs / 1000).toFixed(2)}s
                              </span>
                            </>
                          )}
                        </div>

                        {msg.toolCalls && msg.toolCalls.length > 0 && (
                          <div className="space-y-2">
                            {msg.toolCalls.map((tc) => (
                              <ToolCallCard key={tc.id} toolCall={tc} />
                            ))}
                          </div>
                        )}

                        {msg.role === 'assistant' && thinkingText && (
                          <ThinkingBlock thinking={thinkingText} />
                        )}

                        <div
                          className={`rounded-2xl border px-4 py-3 ${
                            msg.role === 'user'
                              ? 'border-slate-200 bg-[#F7F7F9] text-sm leading-relaxed whitespace-pre-wrap text-slate-900 dark:border-slate-800 dark:bg-[#161C2C] dark:text-slate-100'
                              : 'border-slate-200/80 bg-white dark:border-slate-800 dark:bg-[#111827]'
                          }`}
                        >
                          {msg.role === 'user' ? (
                            msg.content
                          ) : (
                            <MarkdownMessage content={answerText || msg.content} />
                          )}
                        </div>
                      </motion.div>
                    );
                  })}

                  {isRunning && (
                    <motion.div
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      className="space-y-2.5"
                    >
                      <div className="flex items-center gap-2 text-xs">
                        <RefreshCw className="h-3.5 w-3.5 animate-spin text-[#7C68EE]" />
                        <span className="cortex-shimmer-text font-medium">
                          Streaming Cortex response...
                        </span>
                      </div>

                      {liveToolCalls.map((tc) => (
                        <ToolCallCard
                          key={tc.id}
                          toolCall={tc}
                          approvalId={
                            pendingApproval?.toolCall.id === tc.id
                              ? pendingApproval.approvalId
                              : undefined
                          }
                          onApprove={onApproveTool}
                        />
                      ))}

                      {(liveParsed.thinking || liveParsed.isThinkingOpen) && (
                        <ThinkingBlock
                          thinking={liveParsed.thinking}
                          isStreaming={liveParsed.isThinkingOpen || !liveParsed.answer}
                        />
                      )}

                      {liveParsed.answer && (
                        <div className="rounded-2xl border border-[#DDD6FE] bg-white px-4 py-3 shadow-[0_0_24px_-10px_rgba(124,104,238,0.35)] dark:border-[#2E2759] dark:bg-[#111827]">
                          <MarkdownMessage content={liveParsed.answer} />
                        </div>
                      )}
                    </motion.div>
                  )}

                  {errorMessage && (
                    <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
                      {errorMessage}
                    </div>
                  )}

                  <div ref={scrollEndRef} />
                </div>
              </div>

              <div className="border-t border-slate-100 px-3 py-2.5 sm:px-6 sm:py-4 dark:border-slate-800">
                {renderComposer(true)}
              </div>
            </>
          )}
        </div>

        {/* Right Side Inspector Drawer (Full-screen overlay on mobile, side drawer on md+) */}
        {inspectorOpen && (
          <aside className="fixed inset-0 z-40 flex flex-col bg-[#FAFAFC] pt-safe pb-safe md:static md:z-auto md:w-80 lg:w-96 md:shrink-0 md:border-l md:border-slate-200 dark:bg-[#0F1420] dark:md:border-slate-800">
            <div className="flex h-13 sm:h-auto items-center justify-between border-b border-slate-200 px-3 py-2.5 dark:border-slate-800">
              <div className="flex items-center gap-1 rounded-lg bg-slate-200/60 p-0.5 dark:bg-slate-800">
                {(
                  [
                    { id: 'files', label: 'Files', icon: Code2 },
                    { id: 'preview', label: 'Preview', icon: Eye },
                    { id: 'memory', label: 'Memory', icon: Brain },
                  ] as const
                ).map((t) => {
                  const Icon = t.icon;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setInspectorTab(t.id)}
                      className={`inline-flex min-h-[36px] sm:min-h-0 items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
                        inspectorTab === t.id
                          ? 'bg-white text-slate-900 shadow-2xs dark:bg-slate-700 dark:text-white'
                          : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      <Icon className="h-3 w-3" />
                      <span>{t.label}</span>
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                onClick={() => setInspectorOpen(false)}
                aria-label="Close inspector"
                className="flex h-10 w-10 sm:h-auto sm:w-auto items-center justify-center rounded-lg p-1 text-slate-500 hover:text-slate-700 cursor-pointer dark:text-slate-400"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {inspectorTab === 'files' && (
              <div className="flex-1 overflow-y-auto p-3 space-y-2">
                {filePaths.length === 0 ? (
                  <p className="p-2 text-xs text-slate-500">
                    No files in workspace yet. Attach a file or ask Cortex to write one.
                  </p>
                ) : (
                  filePaths.map((p) => (
                    <div
                      key={p}
                      className="rounded-xl border border-slate-200 bg-white p-3 text-xs dark:border-slate-800 dark:bg-[#111827]"
                    >
                      <div className="flex items-center justify-between font-mono font-medium text-slate-900 dark:text-slate-100">
                        <span className="inline-flex items-center gap-1.5 truncate">
                          <FileCode className="h-3.5 w-3.5 shrink-0 text-[#7C68EE]" />
                          {p}
                        </span>
                        <span className="text-[11px] text-slate-400 tabular-nums">
                          {session.files[p].content.length}c
                        </span>
                      </div>
                      <pre className="mt-2 max-h-36 overflow-auto rounded bg-slate-950 p-2 font-mono text-[11px] text-slate-100">
                        {session.files[p].content}
                      </pre>
                    </div>
                  ))
                )}
              </div>
            )}

            {inspectorTab === 'preview' && (
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="flex items-center justify-between border-b border-slate-200 px-3 py-2 text-xs dark:border-slate-800">
                  <span className="text-slate-500">esbuild sandbox preview</span>
                  <button
                    type="button"
                    onClick={() => void refreshPreview()}
                    className="inline-flex items-center gap-1 text-slate-700 hover:underline cursor-pointer dark:text-slate-300"
                  >
                    <RefreshCw className={`h-3 w-3 ${loadingPreview ? 'animate-spin' : ''}`} />
                    <span>Reload</span>
                  </button>
                </div>
                <iframe
                  title="Cortex Workspace Preview"
                  sandbox="allow-scripts"
                  srcDoc={previewHtml}
                  className="min-h-0 flex-1 w-full bg-white"
                />
              </div>
            )}

            {inspectorTab === 'memory' && (
              <div className="flex-1 overflow-y-auto p-3 space-y-2">
                <div className="flex items-center justify-between px-1 text-xs">
                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                    Active AI Memory
                  </span>
                  <button
                    type="button"
                    onClick={() => onNavigateTab('library')}
                    className="text-[#6D5DF6] hover:underline cursor-pointer"
                  >
                    Edit in Library
                  </button>
                </div>
                {globalMemoryCount === 0 && sessionMemoryCount === 0 ? (
                  <p className="p-2 text-xs text-slate-500">
                    No memories saved yet. Add facts in Library or tell Cortex what to remember.
                  </p>
                ) : (
                  [...Object.values(globalMemory), ...Object.values(session.memory)].map((m) => (
                    <div
                      key={`${m.scope}:${m.key}`}
                      className="rounded-xl border border-slate-200 bg-white p-3 text-xs dark:border-slate-800 dark:bg-[#111827]"
                    >
                      <div className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                        {m.key} <span className="font-sans font-normal text-slate-400">· {m.scope}</span>
                      </div>
                      <p className="mt-1 text-slate-600 dark:text-slate-300">{m.value}</p>
                    </div>
                  ))
                )}
              </div>
            )}
          </aside>
        )}
      </div>
    </div>
  );
};
