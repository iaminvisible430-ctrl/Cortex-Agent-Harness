import React, { useEffect, useRef, useState } from 'react';
import { CornerDownLeft, FolderOpen, Play, RotateCcw, Terminal } from 'lucide-react';
import { motion } from 'motion/react';
import type { SessionState, TerminalEntry } from '../../shared/types.ts';

interface TerminalViewProps {
  session: SessionState;
  entries: TerminalEntry[];
  onExecuteCommand: (command: string) => Promise<TerminalEntry>;
  onClearTerminal: () => void;
}

const QUICK_COMMANDS = [
  'ls -la',
  'find',
  'git status',
  'esbuild',
  'node -e "console.log({ files: require(\'fs\').readdirSync() })"',
  'help',
];

export const TerminalView: React.FC<TerminalViewProps> = ({
  session,
  entries,
  onExecuteCommand,
  onClearTerminal,
}) => {
  const [input, setInput] = useState('');
  const [running, setRunning] = useState(false);
  const [cmdHistory, setCmdHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);

  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const currentCwd = entries[entries.length - 1]?.cwd || '/';
  const fileCount = Object.keys(session.files).length;

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [entries.length]);

  const runCmd = async (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || running) return;
    if (trimmed === 'clear') {
      onClearTerminal();
      setInput('');
      return;
    }
    setRunning(true);
    setCmdHistory((prev) => [trimmed, ...prev.slice(0, 49)]);
    setHistoryIdx(-1);
    setInput('');
    try {
      await onExecuteCommand(trimmed);
    } finally {
      setRunning(false);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col px-3.5 py-4 sm:px-6 sm:py-7">
      <div className="mx-auto flex min-h-0 w-full max-w-5xl flex-1 flex-col space-y-3.5 sm:space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3 border-b border-slate-200 pb-3.5 sm:pb-4 dark:border-slate-800">
          <div>
            <h1 className="font-display text-xl sm:text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
              Sandbox Terminal
            </h1>
            <p className="mt-1 text-xs sm:text-sm text-slate-500 dark:text-slate-400">
              Virtual POSIX shell &amp; Node/TypeScript VM bound directly to your session workspace ({fileCount} files).
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300">
              <FolderOpen className="h-3.5 w-3.5 text-[#7C68EE]" />
              /workspace{currentCwd === '/' ? '' : currentCwd}
            </span>
            <button
              type="button"
              onClick={onClearTerminal}
              className="inline-flex min-h-[38px] sm:min-h-0 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Clear</span>
            </button>
          </div>
        </div>

        {/* Quick Command Strip */}
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-0.5 sm:flex-wrap">
          {QUICK_COMMANDS.map((cmd) => (
            <button
              key={cmd}
              type="button"
              onClick={() => void runCmd(cmd)}
              disabled={running}
              className="inline-flex min-h-[36px] sm:min-h-0 shrink-0 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 font-mono text-[11px] text-slate-700 hover:border-[#8B7BF7] hover:text-[#5B47E0] cursor-pointer dark:border-slate-800 dark:bg-[#111827] dark:text-slate-300"
            >
              <Play className="h-2.5 w-2.5 text-[#7C68EE]" />
              <span className="max-w-[200px] sm:max-w-[240px] truncate">{cmd}</span>
            </button>
          ))}
        </div>

        {/* Terminal Window */}
        <motion.div
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.2 }}
          onClick={() => inputRef.current?.focus()}
          className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-slate-200 bg-[#0A0E1A] text-slate-100 shadow-lg dark:border-slate-800"
        >
          <div className="flex items-center justify-between border-b border-slate-800/80 bg-[#0F1526] px-4 py-2.5 text-xs text-slate-400">
            <div className="flex items-center gap-2 font-mono">
              <Terminal className="h-3.5 w-3.5 text-[#A78BFA]" />
              <span>cortex-sandbox</span>
              <span className="text-slate-600">·</span>
              <span className="text-slate-500">Node VM + esbuild</span>
            </div>
            <span className="font-mono text-[11px] text-slate-500 tabular-nums">
              {entries.length} commands
            </span>
          </div>

          <div className="flex-1 overflow-y-auto p-4 font-mono text-xs leading-relaxed space-y-3">
            {entries.length === 0 && (
              <div className="text-slate-400 space-y-1">
                <p className="text-[#C4B5FD]">Cortex Sandbox Shell initialized.</p>
                <p>
                  Try <code className="text-slate-200">ls -la</code>,{' '}
                  <code className="text-slate-200">echo &quot;hello&quot; &gt; hello.txt</code>,{' '}
                  <code className="text-slate-200">node -e &quot;console.log(2+2)&quot;</code>, or{' '}
                  <code className="text-slate-200">help</code>.
                </p>
              </div>
            )}

            {entries.map((entry) => (
              <div key={entry.id} className="space-y-1">
                <div className="flex items-center gap-2 text-slate-200">
                  <span className="text-[#A78BFA]">
                    cortex:{entry.cwd === '/' ? '~' : entry.cwd}$
                  </span>
                  <span>{entry.command}</span>
                </div>
                {entry.stdout && entry.stdout !== '__CLEAR__' && (
                  <pre className="whitespace-pre-wrap break-words text-slate-300 pl-3 border-l border-slate-800">
                    {entry.stdout}
                  </pre>
                )}
                {entry.stderr && (
                  <pre className="whitespace-pre-wrap break-words text-rose-400 pl-3 border-l border-rose-900/60">
                    {entry.stderr}
                  </pre>
                )}
              </div>
            ))}
            <div ref={endRef} />
          </div>

          {/* Prompt Line */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void runCmd(input);
            }}
            className="flex items-center gap-2 border-t border-slate-800/80 bg-[#0F1526] px-3 sm:px-4 py-2.5 sm:py-3 font-mono text-xs"
          >
            <span className="shrink-0 text-[#A78BFA]">
              cortex:{currentCwd === '/' ? '~' : currentCwd}$
            </span>
            <input
              ref={inputRef}
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  const nextIdx = Math.min(cmdHistory.length - 1, historyIdx + 1);
                  if (cmdHistory[nextIdx] !== undefined) {
                    setHistoryIdx(nextIdx);
                    setInput(cmdHistory[nextIdx]);
                  }
                } else if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  const nextIdx = historyIdx - 1;
                  if (nextIdx < 0) {
                    setHistoryIdx(-1);
                    setInput('');
                  } else if (cmdHistory[nextIdx] !== undefined) {
                    setHistoryIdx(nextIdx);
                    setInput(cmdHistory[nextIdx]);
                  }
                }
              }}
              placeholder={running ? 'Running...' : 'Enter command...'}
              disabled={running}
              className="min-w-0 flex-1 bg-transparent text-base sm:text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={running || !input.trim()}
              className="inline-flex min-h-[38px] sm:min-h-0 shrink-0 items-center gap-1 rounded-md bg-[#7C68EE] px-3 sm:px-2.5 py-1.5 sm:py-1 text-xs sm:text-[11px] font-medium text-white hover:bg-[#6B56E6] disabled:opacity-40 cursor-pointer"
            >
              <span>Run</span>
              <CornerDownLeft className="h-3 w-3" />
            </button>
          </form>
        </motion.div>
      </div>
    </div>
  );
};
