import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Layers,
  Play,
  Plus,
  Power,
  Search,
  Trash2,
  Wrench,
  XCircle,
} from 'lucide-react';
import type {
  AgentPresetId,
  CustomPluginSpec,
  PresetDefinition,
  SessionState,
  ToolCategory,
  ToolVerificationResult,
} from '../../shared/types.ts';

interface CatalogTool {
  name: string;
  category: ToolCategory;
  isWrite: boolean;
  description: string;
}

interface ExploreViewProps {
  session: SessionState;
  presets: PresetDefinition[];
  onSelectPreset: (id: AgentPresetId) => Promise<void>;
  onMountCustomPlugin: (plugin: CustomPluginSpec) => Promise<void>;
  onToggleCustomPlugin: (pluginId: string, enabled: boolean) => Promise<void>;
  onRemoveCustomPlugin: (pluginId: string) => Promise<void>;
  onToggleTool: (toolName: string) => Promise<void>;
}

const DEFAULT_HANDLER = `const text = String(input ?? '').trim();
const words = text ? text.split(/\\s+/).length : 0;
return {
  words,
  characters: text.length,
  lines: text ? text.split('\\n').length : 0,
};`;

export const ExploreView: React.FC<ExploreViewProps> = ({
  session,
  presets,
  onSelectPreset,
  onMountCustomPlugin,
  onToggleCustomPlugin,
  onRemoveCustomPlugin,
  onToggleTool,
}) => {
  const [verifying, setVerifying] = useState(false);
  const [verifyResults, setVerifyResults] = useState<ToolVerificationResult[] | null>(null);
  const [catalogTools, setCatalogTools] = useState<CatalogTool[]>([]);
  const [toolSearch, setToolSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [toolName, setToolName] = useState('');
  const [toolDescription, setToolDescription] = useState('');
  const [parameterName, setParameterName] = useState('input');
  const [handlerCode, setHandlerCode] = useState(DEFAULT_HANDLER);
  const [mounting, setMounting] = useState(false);
  const [mountError, setMountError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/tools?presetId=${encodeURIComponent(session.presetId)}`)
      .then((r) => r.json() as Promise<{ tools?: CatalogTool[] }>)
      .then((data) => {
        if (!cancelled) {
          setCatalogTools(data.tools ?? []);
        }
      })
      .catch(() => {
        // Ignore transient errors
      });
    return () => {
      cancelled = true;
    };
  }, [session.presetId, session.customPlugins.length]);

  const categories = useMemo(() => {
    const set = new Set(catalogTools.map((t) => t.category));
    return ['all', ...Array.from(set).sort()];
  }, [catalogTools]);

  const filteredTools = useMemo(() => {
    const q = toolSearch.trim().toLowerCase();
    return catalogTools.filter((t) => {
      if (categoryFilter !== 'all' && t.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        t.name.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.category.toLowerCase().includes(q)
      );
    });
  }, [catalogTools, categoryFilter, toolSearch]);

  const handleRunVerification = async () => {
    setVerifying(true);
    try {
      const res = await fetch('/api/tools/verify', { method: 'POST' });
      const data = (await res.json()) as { results?: ToolVerificationResult[] };
      setVerifyResults(data.results ?? []);
    } finally {
      setVerifying(false);
    }
  };

  const handleMount = async (e: React.FormEvent) => {
    e.preventDefault();
    setMountError(null);
    setMounting(true);
    try {
      await onMountCustomPlugin({
        id: `custom/${toolName.replace(/[^a-z0-9_]/gi, '_').toLowerCase()}`,
        name: name.trim(),
        description: description.trim() || 'Custom mounted tool plugin',
        toolName: toolName.trim(),
        toolDescription: toolDescription.trim() || 'Custom tool',
        parameterName: parameterName.trim() || 'input',
        parameterDescription: 'Input argument',
        handlerCode,
        enabled: true,
        createdAt: Date.now(),
      });
      setName('');
      setDescription('');
      setToolName('');
      setToolDescription('');
    } catch (err) {
      setMountError(err instanceof Error ? err.message : 'Failed to mount plugin');
    } finally {
      setMounting(false);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto px-4 py-5 sm:px-6 sm:py-7">
      <div className="mx-auto max-w-5xl space-y-6 sm:space-y-8">
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-5 dark:border-slate-800">
          <div>
            <h1 className="font-display text-xl sm:text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
              Explore Plugins & Tool Runtime
            </h1>
            <p className="mt-1 text-xs sm:text-sm text-slate-500 dark:text-slate-400">
              Inspect active Cordis plugins, manage {catalogTools.length} mounted tools, switch presets, and verify live tool execution.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleRunVerification()}
            disabled={verifying}
            className="inline-flex min-h-[42px] sm:min-h-0 w-full sm:w-auto items-center justify-center gap-2 rounded-xl bg-[#111827] px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE] dark:hover:bg-[#6B56E6]"
          >
            <Play className="h-3.5 w-3.5" />
            <span>
              {verifying
                ? `Verifying ${catalogTools.length || 'all'} tools...`
                : 'Verify All Harness Tools'}
            </span>
          </button>
        </div>

        {verifyResults && (
          <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Tool Execution Self-Test
              </h2>
              <span className="font-mono text-xs text-slate-500 tabular-nums">
                {verifyResults.filter((r) => r.status === 'passed').length}/{verifyResults.length} passed
              </span>
            </div>
            <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {verifyResults.map((res) => (
                <div
                  key={res.name}
                  className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs dark:border-slate-800"
                  title={res.detail}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    {res.status === 'passed' ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                    ) : (
                      <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-600" />
                    )}
                    <span className="truncate font-mono font-medium text-slate-900 dark:text-slate-100">
                      {res.name}
                    </span>
                  </div>
                  <span className="font-mono text-[11px] text-slate-400 tabular-nums shrink-0">
                    {res.category} · {res.durationMs}ms
                  </span>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Presets */}
        <section className="space-y-3">
          <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
            Agent Composition Presets
          </h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {presets.map((preset) => {
              const active = preset.id === session.presetId;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => void onSelectPreset(preset.id)}
                  className={`rounded-2xl border p-4 text-left transition-colors cursor-pointer ${
                    active
                      ? 'border-[#8B7BF7] bg-[#F6F4FF] dark:border-[#7C68EE] dark:bg-[#191630]'
                      : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-[#111827]'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {preset.name}
                    </span>
                    <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      {active ? 'Active' : preset.toolMode}
                    </span>
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                    {preset.description}
                  </p>
                </button>
              );
            })}
          </div>
        </section>

        {/* Categorized Tool Catalog */}
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              Tool Catalog ({filteredTools.length}/{catalogTools.length})
            </h2>
            <div className="flex w-full sm:w-auto flex-wrap items-center gap-2">
              <div className="relative flex-1 sm:flex-none">
                <Search className="pointer-events-none absolute left-2.5 top-2.5 sm:top-2 h-3.5 w-3.5 text-slate-400" />
                <input
                  type="text"
                  value={toolSearch}
                  onChange={(e) => setToolSearch(e.target.value)}
                  placeholder="Filter tools..."
                  className="w-full sm:w-48 rounded-lg border border-slate-200 bg-white py-2 sm:py-1.5 pl-8 pr-3 text-base sm:text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                />
              </div>
              <select
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-2 sm:py-1.5 text-base sm:text-xs text-slate-700 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
              >
                {categories.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat === 'all' ? 'All categories' : cat}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {filteredTools.map((tool) => {
              const disabled = session.disabledTools.includes(tool.name);
              return (
                <button
                  key={tool.name}
                  type="button"
                  onClick={() => void onToggleTool(tool.name)}
                  className={`flex flex-col justify-between rounded-xl border p-3.5 text-left transition-colors cursor-pointer ${
                    disabled
                      ? 'border-slate-200/70 bg-slate-50/50 opacity-60 dark:border-slate-800 dark:bg-slate-900/40'
                      : 'border-slate-200 bg-white hover:border-[#8B7BF7] dark:border-slate-800 dark:bg-[#111827]'
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`font-mono text-xs font-semibold ${
                          disabled
                            ? 'text-slate-400 line-through'
                            : 'text-slate-900 dark:text-slate-100'
                        }`}
                      >
                        {tool.name}
                      </span>
                      <span className="font-mono text-[10px] text-slate-400">
                        {tool.category} · {tool.isWrite ? 'write' : 'read'}
                      </span>
                    </div>
                    <p className="mt-1.5 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                      {tool.description}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
          {/* Active Fibers */}
          <section className="space-y-3 lg:col-span-7">
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              Mounted Cordis Plugins ({session.plugins.length})
            </h2>
            <div className="divide-y divide-slate-200 rounded-2xl border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-[#111827]">
              {session.plugins.map((plugin) => (
                <div key={plugin.id} className="p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                        <Layers className="h-4 w-4 shrink-0 text-[#7C68EE]" />
                        <span className="truncate">{plugin.name}</span>
                      </div>
                      <p className="mt-0.5 font-mono text-[11px] text-slate-400">
                        {plugin.packageName} · {plugin.state}
                      </p>
                      <p className="mt-1.5 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                        {plugin.description}
                      </p>
                      {plugin.tools.length > 0 && (
                        <div className="mt-2.5 flex flex-wrap gap-1.5">
                          {plugin.tools.map((tool) => {
                            const disabled = session.disabledTools.includes(tool);
                            return (
                              <button
                                key={tool}
                                type="button"
                                onClick={() => void onToggleTool(tool)}
                                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[11px] cursor-pointer ${
                                  disabled
                                    ? 'border-slate-200 text-slate-400 line-through dark:border-slate-800'
                                    : 'border-slate-200 bg-slate-50 text-slate-800 hover:border-[#8B7BF7] dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-200'
                                }`}
                                title="Click to toggle tool availability"
                              >
                                <Wrench className="h-2.5 w-2.5" />
                                <span>{tool}</span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                    {plugin.removable && (
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => void onToggleCustomPlugin(plugin.id, plugin.state !== 'active')}
                          className="rounded border border-slate-200 p-1.5 text-slate-500 hover:bg-slate-50 cursor-pointer dark:border-slate-700"
                        >
                          <Power className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void onRemoveCustomPlugin(plugin.id)}
                          className="rounded border border-slate-200 p-1.5 text-rose-600 hover:bg-rose-50 cursor-pointer dark:border-slate-700"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Author Custom Plugin */}
          <section className="space-y-3 lg:col-span-5">
            <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              Mount Custom Tool Plugin
            </h2>
            <form
              onSubmit={handleMount}
              className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#111827]"
            >
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Plugin display name"
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-base sm:text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <input
                  type="text"
                  required
                  value={toolName}
                  onChange={(e) => setToolName(e.target.value)}
                  placeholder="tool_name"
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-base sm:text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                />
                <input
                  type="text"
                  required
                  value={parameterName}
                  onChange={(e) => setParameterName(e.target.value)}
                  placeholder="param_name"
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-base sm:text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                />
              </div>
              <input
                type="text"
                required
                value={toolDescription}
                onChange={(e) => setToolDescription(e.target.value)}
                placeholder="Tool description for the AI model"
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-base sm:text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
              <input
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Plugin notes (optional)"
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-base sm:text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
              <textarea
                rows={6}
                value={handlerCode}
                onChange={(e) => setHandlerCode(e.target.value)}
                spellCheck={false}
                className="w-full rounded-lg border border-slate-200 bg-slate-950 p-3 font-mono text-sm sm:text-xs text-slate-100 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700"
              />
              {mountError && <p className="text-xs text-rose-600">{mountError}</p>}
              <button
                type="submit"
                disabled={mounting}
                className="inline-flex min-h-[44px] sm:min-h-0 w-full items-center justify-center gap-1.5 rounded-xl bg-[#111827] px-4 py-2.5 text-xs font-medium text-white hover:bg-slate-800 cursor-pointer dark:bg-[#7C68EE]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{mounting ? 'Mounting...' : 'Mount Plugin'}</span>
              </button>
            </form>
          </section>
        </div>
      </div>
    </div>
  );
};
