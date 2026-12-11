import React, { useState } from 'react';
import { Brain, ChevronDown, ChevronRight } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';

interface ThinkingBlockProps {
  thinking: string;
  isStreaming?: boolean;
}

export const ThinkingBlock: React.FC<ThinkingBlockProps> = ({ thinking, isStreaming = false }) => {
  const [expanded, setExpanded] = useState(isStreaming);

  if (!thinking && !isStreaming) return null;

  return (
    <div className="overflow-hidden rounded-xl border border-[#DDD6FE] bg-[#FAF8FF] dark:border-[#2E2759] dark:bg-[#131126]">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className={`flex w-full items-center justify-between gap-2 px-3.5 py-2 text-left text-xs cursor-pointer ${
          isStreaming ? 'cortex-shimmer-bar' : ''
        }`}
      >
        <div className="flex items-center gap-2">
          <Brain className="h-3.5 w-3.5 text-[#7C68EE] dark:text-[#A78BFA]" />
          <span
            className={`font-medium ${
              isStreaming
                ? 'cortex-shimmer-text'
                : 'text-slate-700 dark:text-slate-200'
            }`}
          >
            {isStreaming ? 'Thinking...' : 'Thought process'}
          </span>
        </div>
        <span className="text-slate-400">
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>

      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="overflow-hidden border-t border-[#EAE5FF] dark:border-[#26204A]"
          >
            <div className="max-h-60 overflow-y-auto px-3.5 py-2.5 text-xs leading-relaxed whitespace-pre-wrap text-slate-600 dark:text-slate-300">
              {thinking}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
