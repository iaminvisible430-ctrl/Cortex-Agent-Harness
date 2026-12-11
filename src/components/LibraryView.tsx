import React, { useState } from 'react';
import { Bookmark, Brain, Play, Plus, Trash2 } from 'lucide-react';
import type { MemoryEntry, SavedPrompt, SessionState } from '../../shared/types.ts';

interface LibraryViewProps {
  session: SessionState;
  globalMemory: Record<string, MemoryEntry>;
  savedPrompts: SavedPrompt[];
  onSaveMemory: (key: string, value: string, scope: 'global' | 'session') => Promise<void>;
  onDeleteMemory: (key: string, scope: 'global' | 'session') => Promise<void>;
  onSavePrompt: (title: string, content: string) => void;
  onDeletePrompt: (id: string) => void;
  onUsePrompt: (content: string) => void;
}

export const LibraryView: React.FC<LibraryViewProps> = ({
  session,
  globalMemory,
  savedPrompts,
  onSaveMemory,
  onDeleteMemory,
  onSavePrompt,
  onDeletePrompt,
  onUsePrompt,
}) => {
  const [memKey, setMemKey] = useState('');
  const [memVal, setMemVal] = useState('');
  const [memScope, setMemScope] = useState<'global' | 'session'>('global');
  const [promptTitle, setPromptTitle] = useState('');
  const [promptContent, setPromptContent] = useState('');

  const handleAddMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memKey.trim() || !memVal.trim()) return;
    await onSaveMemory(memKey.trim(), memVal.trim(), memScope);
    setMemKey('');
    setMemVal('');
  };

  const handleAddPrompt = (e: React.FormEvent) => {
    e.preventDefault();
    if (!promptTitle.trim() || !promptContent.trim()) return;
    onSavePrompt(promptTitle.trim(), promptContent.trim());
    setPromptTitle('');
    setPromptContent('');
  };

  const globalList = Object.values(globalMemory).sort((a, b) => b.updatedAt - a.updatedAt);
  const sessionList = Object.values(session.memory).sort((a, b) => b.updatedAt - a.updatedAt);

  return (
    <div className="flex-1 overflow-y-auto px-4 py-5 sm:px-6 sm:py-7">
      <div className="mx-auto max-w-5xl space-y-6 sm:space-y-8">
        <div className="border-b border-slate-200 pb-5 dark:border-slate-800">
          <h1 className="font-display text-xl sm:text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Memory & Prompt Library
          </h1>
          <p className="mt-1 text-xs sm:text-sm text-slate-500 dark:text-slate-400">
            Global memories persist across every chat and are injected into the AI&apos;s system context automatically.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-6 sm:gap-8 lg:grid-cols-2">
          {/* AI Context Memory */}
          <section className="space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Brain className="h-4 w-4 text-[#7C68EE]" />
                <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                  AI Context Memory
                </h2>
              </div>
              <span className="text-xs text-slate-500 tabular-nums">
                {globalList.length} global · {sessionList.length} session
              </span>
            </div>

            <form
              onSubmit={handleAddMemory}
              className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#111827]"
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <input
                  type="text"
                  required
                  value={memKey}
                  onChange={(e) => setMemKey(e.target.value)}
                  placeholder="Memory key (e.g. code.style)"
                  className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-base sm:text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                />
                <select
                  value={memScope}
                  onChange={(e) => setMemScope(e.target.value as 'global' | 'session')}
                  className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-base sm:text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                >
                  <option value="global">Global (all chats)</option>
                  <option value="session">Session (this chat)</option>
                </select>
              </div>
              <textarea
                rows={2}
                required
                value={memVal}
                onChange={(e) => setMemVal(e.target.value)}
                placeholder="Fact, preference, or project constraint to inject into AI context..."
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-base sm:text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
              <button
                type="submit"
                className="inline-flex min-h-[44px] sm:min-h-0 w-full items-center justify-center gap-1.5 rounded-xl bg-[#111827] px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 cursor-pointer dark:bg-[#7C68EE]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Save Memory Entry</span>
              </button>
            </form>

            <div className="space-y-3">
              {globalList.length === 0 && sessionList.length === 0 ? (
                <div className="rounded-2xl border border-slate-200 bg-white p-5 text-xs text-slate-500 dark:border-slate-800 dark:bg-[#111827] dark:text-slate-400">
                  No memories stored yet. Add one above or ask Cortex in chat to remember something for you.
                </div>
              ) : (
                <div className="divide-y divide-slate-200 rounded-2xl border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-[#111827]">
                  {[...globalList, ...sessionList].map((entry) => (
                    <div key={`${entry.scope}:${entry.key}`} className="flex items-start justify-between gap-3 p-3.5 text-xs">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                            {entry.key}
                          </span>
                          <span className="text-[11px] text-slate-400">· {entry.scope}</span>
                        </div>
                        <p className="mt-1 text-slate-600 dark:text-slate-300">{entry.value}</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void onDeleteMemory(entry.key, entry.scope)}
                        className="rounded p-1 text-slate-400 hover:text-rose-600 cursor-pointer"
                        title="Delete memory"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>

          {/* Saved Prompts */}
          <section className="space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Bookmark className="h-4 w-4 text-[#7C68EE]" />
                <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                  Saved Prompts
                </h2>
              </div>
              <span className="text-xs text-slate-500 tabular-nums">{savedPrompts.length} saved</span>
            </div>

            <form
              onSubmit={handleAddPrompt}
              className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#111827]"
            >
              <input
                type="text"
                required
                value={promptTitle}
                onChange={(e) => setPromptTitle(e.target.value)}
                placeholder="Prompt title"
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-base sm:text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
              <textarea
                rows={3}
                required
                value={promptContent}
                onChange={(e) => setPromptContent(e.target.value)}
                placeholder="Reusable prompt text..."
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-base sm:text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
              <button
                type="submit"
                className="inline-flex min-h-[44px] sm:min-h-0 w-full items-center justify-center gap-1.5 rounded-xl bg-[#111827] px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 cursor-pointer dark:bg-[#7C68EE]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Add Prompt</span>
              </button>
            </form>

            {savedPrompts.length === 0 ? (
              <div className="rounded-2xl border border-slate-200 bg-white p-5 text-xs text-slate-500 dark:border-slate-800 dark:bg-[#111827] dark:text-slate-400">
                No saved prompts yet. Save prompts you reuse frequently to launch them in one click from the composer.
              </div>
            ) : (
              <div className="divide-y divide-slate-200 rounded-2xl border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-[#111827]">
                {savedPrompts.map((p) => (
                  <div key={p.id} className="p-3.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-slate-900 dark:text-slate-100">{p.title}</span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => onUsePrompt(p.content)}
                          className="inline-flex items-center gap-1 rounded-md bg-[#F3F0FF] px-2.5 py-1 font-medium text-[#6D5DF6] hover:bg-[#E8E2FF] cursor-pointer dark:bg-slate-800 dark:text-[#A78BFA]"
                        >
                          <Play className="h-3 w-3" />
                          <span>Use</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onDeletePrompt(p.id)}
                          className="rounded p-1 text-slate-400 hover:text-rose-600 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                    <p className="mt-1.5 line-clamp-2 text-slate-600 dark:text-slate-400">{p.content}</p>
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
