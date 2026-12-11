export interface ParsedThinkingResponse {
  thinking: string;
  answer: string;
  isThinkingOpen: boolean;
}

/**
 * Extracts <thinking>...</thinking> XML blocks cleanly from either
 * complete assistant messages or in-progress streamed chunks.
 */
export function splitThinkingContent(raw: string): ParsedThinkingResponse {
  if (!raw) {
    return { thinking: '', answer: '', isThinkingOpen: false };
  }

  const thoughts: string[] = [];
  let remaining = raw.replace(/<thinking>([\s\S]*?)<\/thinking>/gi, (_m, inner: string) => {
    const clean = inner.trim();
    if (clean) thoughts.push(clean);
    return '';
  });

  let isThinkingOpen = false;
  const openIdx = remaining.search(/<thinking>/i);
  if (openIdx !== -1) {
    isThinkingOpen = true;
    const partial = remaining.slice(openIdx + '<thinking>'.length).trim();
    if (partial) thoughts.push(partial);
    remaining = remaining.slice(0, openIdx);
  }

  return {
    thinking: thoughts.join('\n\n'),
    answer: remaining.trim(),
    isThinkingOpen,
  };
}
