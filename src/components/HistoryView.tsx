import React, { useEffect, useState } from 'react';
import { CheckCircle2, Clock, AlertCircle } from 'lucide-react';
import type { SessionState } from '../../shared/types.ts';

interface HistoryViewProps {
  session: SessionState;
}

interface HealthInfo {
  ok: boolean;
  runtime: string;
  geminiConfigured: boolean;
  vercel: boolean;
}

export const HistoryView: React.FC<HistoryViewProps> = ({ session }) => {
  const [health, setHealth] = useState<HealthInfo | null>(null);

  useEffect(() => {
    fetch('/api/health')
      .then((r) => r.json())
      .then((data: HealthInfo) => setHealth(data))
      .catch(() => setHealth(null));
  }, []);

  return (
    <div className="flex-1 overflow-y-auto px-4 py-5 sm:px-6 sm:py-7">
      <div className="mx-auto max-w-5xl space-y-6 sm:space-y-8">
        <div className="border-b border-slate-200 pb-5 dark:border-slate-800">
          <h1 className="font-display text-xl sm:text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Context Assembly & Execution History
          </h1>
          <p className="mt-1 text-xs sm:text-sm text-slate-500 dark:text-slate-400">
            Inspect the exact prompt sections injected into the model, chronological tool trajectory, and deployment health.
          </p>
        </div>

        <section className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#111827]">
            <div className="text-xs text-slate-500 dark:text-slate-400">Harness Runtime</div>
            <div className="mt-1.5 flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
              {health?.ok ? (
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              ) : (
                <AlertCircle className="h-4 w-4 text-amber-600" />
              )}
              <span>{health?.ok ? 'Online' : 'Checking...'}</span>
            </div>
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#111827]">
            <div className="text-xs text-slate-500 dark:text-slate-400">Gemini API Key</div>
            <div className="mt-1.5 flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
              {health?.geminiConfigured ? (
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              ) : (
                <AlertCircle className="h-4 w-4 text-amber-600" />
              )}
              <span>{health?.geminiConfigured ? 'Configured' : 'Not configured'}</span>
            </div>
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#111827]">
            <div className="text-xs text-slate-500 dark:text-slate-400">Vercel Deployment</div>
            <div className="mt-1.5 flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              <span>api/index.ts + vercel.json ready</span>
            </div>
          </div>
        </section>

        <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Last Prompt Context Snapshot
              </h2>
              {session.lastPromptAssembly && (
                <span className="font-mono text-xs text-slate-500 tabular-nums">
                  ~{session.lastPromptAssembly.estimatedTokens} tokens · {session.lastPromptAssembly.totalChars} chars
                </span>
              )}
            </div>

            {!session.lastPromptAssembly ? (
              <div className="rounded-2xl border border-slate-200 bg-white p-5 text-xs text-slate-500 dark:border-slate-800 dark:bg-[#111827] dark:text-slate-400">
                Send a message in this session to inspect the assembled system prompt and injected memory sections.
              </div>
            ) : (
              <div className="space-y-2.5">
                {session.lastPromptAssembly.sections.map((sec) => (
                  <div
                    key={sec.id}
                    className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#111827]"
                  >
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {sec.title}
                      </span>
                      <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                        {sec.pluginId} · {sec.chars}c
                      </span>
                    </div>
                    <pre className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap font-mono text-[11px] text-slate-600 dark:text-slate-300">
                      {sec.content}
                    </pre>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Execution Trajectory
              </h2>
              <span className="font-mono text-xs text-slate-500 tabular-nums">
                {session.trajectory.length} events
              </span>
            </div>

            {session.trajectory.length === 0 ? (
              <div className="rounded-2xl border border-slate-200 bg-white p-5 text-xs text-slate-500 dark:border-slate-800 dark:bg-[#111827] dark:text-slate-400">
                No execution events recorded in this session yet.
              </div>
            ) : (
              <div className="divide-y divide-slate-200 rounded-2xl border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-[#111827]">
                {[...session.trajectory].reverse().map((ev) => (
                  <div key={ev.id} className="p-3.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-slate-900 dark:text-slate-100">
                        {ev.label}
                      </span>
                      <span className="inline-flex items-center gap-1 font-mono text-[11px] text-slate-400 tabular-nums shrink-0">
                        <Clock className="h-3 w-3" />
                        T{ev.turn}·S{ev.step}
                        {ev.durationMs !== undefined ? ` · ${ev.durationMs}ms` : ''}
                      </span>
                    </div>
                    {ev.detail && (
                      <p className="mt-1 truncate font-mono text-[11px] text-slate-500 dark:text-slate-400">
                        {ev.detail}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};
