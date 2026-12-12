import React from 'react';

export function inferAiClientIconId(name?: string): string {
  const lower = (name || '').toLowerCase();
  if (lower.includes('gpt') || lower.includes('openai')) return 'gpt';
  if (lower.includes('claude') || lower.includes('anthropic')) return 'claude';
  if (lower.includes('gemini') || lower.includes('google')) return 'gemini';
  if (lower.includes('cursor') || lower.includes('vscode') || lower.includes('windsurf')) return 'cursor';
  if (lower.includes('github')) return 'github';
  if (lower.includes('vercel')) return 'vercel';
  return 'universal';
}

export const CUSTOM_MCP_LOGO_OPTIONS: Array<{ id: string; label: string }> = [
  { id: 'custom-bolt', label: 'Bolt' },
  { id: 'cloudflare', label: 'Cloudflare' },
  { id: 'custom-database', label: 'Database' },
  { id: 'custom-cloud', label: 'Cloud' },
  { id: 'custom-globe', label: 'Web API' },
  { id: 'custom-terminal', label: 'CLI / Dev' },
  { id: 'custom-shield', label: 'Auth / PKCE' },
  { id: 'custom-bot', label: 'AI Agent' },
  { id: 'custom-sparkles', label: 'Tools' },
];

export type McpAppIconSize = 'xs' | 'sm' | 'md' | 'lg';

const SIZE_CLASSES: Record<McpAppIconSize, { box: string; svg: string }> = {
  xs: { box: 'h-6 w-6 rounded-md', svg: 'h-3.5 w-3.5' },
  sm: { box: 'h-8 w-8 rounded-lg', svg: 'h-4 w-4' },
  md: { box: 'h-10 w-10 rounded-xl', svg: 'h-5 w-5' },
  lg: { box: 'h-12 w-12 rounded-2xl', svg: 'h-6 w-6' },
};

interface McpAppIconProps {
  id: string;
  logoUrl?: string;
  size?: McpAppIconSize;
  className?: string;
}

export const McpAppIcon: React.FC<McpAppIconProps> = ({ id, logoUrl, size = 'md', className = '' }) => {
  const [imgError, setImgError] = React.useState(false);
  const normalized = id.toLowerCase();
  const dim = SIZE_CLASSES[size];

  React.useEffect(() => {
    setImgError(false);
  }, [logoUrl]);

  if (logoUrl && !imgError) {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center overflow-hidden border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <img
          src={logoUrl}
          alt=""
          referrerPolicy="no-referrer"
          onError={() => setImgError(true)}
          className="h-full w-full object-contain p-1"
        />
      </span>
    );
  }

  if (normalized === 'github') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-slate-800/10 bg-[#181717] text-white dark:border-slate-700 dark:bg-[#0D1117] ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="currentColor" className={dim.svg}>
          <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
        </svg>
      </span>
    );
  }

  if (normalized === 'vercel') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-slate-800/10 bg-[#0A0A0A] text-white dark:border-slate-700 dark:bg-white dark:text-[#0A0A0A] ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="currentColor" className={dim.svg}>
          <path d="M12 3.2L22 20.4H2L12 3.2z" />
        </svg>
      </span>
    );
  }

  if (normalized === 'google-tools' || normalized === 'google') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" className={dim.svg}>
          <path
            fill="#4285F4"
            d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
          />
          <path
            fill="#34A853"
            d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
          />
          <path
            fill="#FBBC05"
            d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
          />
          <path
            fill="#EA4335"
            d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
          />
        </svg>
      </span>
    );
  }

  if (normalized === 'gemini') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-indigo-200/80 bg-[#EEF2FF] dark:border-indigo-800/60 dark:bg-indigo-950/60 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" className={dim.svg} fill="none">
          <defs>
            <linearGradient id="cortexGeminiGrad" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#4285F4" />
              <stop offset="55%" stopColor="#7C68EE" />
              <stop offset="100%" stopColor="#EC4899" />
            </linearGradient>
          </defs>
          <path
            d="M12 2C12.8 7.2 16.8 11.2 22 12C16.8 12.8 12.8 16.8 12 22C11.2 16.8 7.2 12.8 2 12C7.2 11.2 11.2 7.2 12 2Z"
            fill="url(#cortexGeminiGrad)"
          />
        </svg>
      </span>
    );
  }

  if (normalized === 'gpt' || normalized === 'openai' || normalized === 'chatgpt') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-emerald-700/20 bg-[#10A37F] text-white dark:border-emerald-500/30 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="currentColor" className={dim.svg}>
          <path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.5 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z" />
        </svg>
      </span>
    );
  }

  if (normalized === 'claude' || normalized === 'anthropic') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-amber-700/20 bg-[#D97757] text-white dark:border-amber-400/30 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="currentColor" className={dim.svg}>
          <path d="M13.827 3.52h3.603L24 20h-3.603l-6.57-16.48zm-7.258 0h3.767L16.906 20h-3.674l-1.343-3.461H5.017L3.674 20H0l6.569-16.48zm4.132 9.959L8.453 7.687 6.205 13.48h4.496z" />
        </svg>
      </span>
    );
  }

  if (normalized === 'cloudflare') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-orange-200 bg-orange-50 text-[#F38020] dark:border-orange-900/50 dark:bg-orange-950/40 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="currentColor" className={dim.svg}>
          <path d="M16.5 17.5H6.2a3.7 3.7 0 0 1-.4-7.38 5.2 5.2 0 0 1 10.02-1.46A4.3 4.3 0 0 1 20.8 13a4.3 4.3 0 0 1-4.3 4.5zm2.4-6.4a2.8 2.8 0 0 1 2.9 2.7 2.8 2.8 0 0 1-2.8 2.8h-.5c.3-.5.5-1.1.5-1.7a3.3 3.3 0 0 0-.1-3.8z" />
        </svg>
      </span>
    );
  }

  if (normalized === 'linear') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-indigo-200 bg-[#5E6AD2] text-white dark:border-indigo-500/30 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="currentColor" className={dim.svg}>
          <path d="M2.85 13.68l7.47 7.47a9.75 9.75 0 0 1-7.47-7.47zm-.41-2.46l10.34 10.34a9.8 9.8 0 0 1-2.06-.22L2.66 13.28a9.8 9.8 0 0 1-.22-2.06zm1.07-2.61L15.4 20.5a9.78 9.78 0 0 1-1.66.65L2.86 10.27c.16-.58.38-1.13.65-1.66zm2.01-2.6l12.47 12.47a9.75 9.75 0 1 0-12.47-12.47z" />
        </svg>
      </span>
    );
  }

  if (normalized === 'notion') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-slate-200 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-white ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" className={dim.svg}>
          <path d="M4.5 6.2L15.8 5l3.7 2.4v11.1L8.2 19.7 4.5 17.3V6.2z" />
          <path d="M9 15.5V9.2l4.8 6.1V9.1" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }

  if (normalized === 'slack') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" className={dim.svg}>
          <path fill="#E01E5A" d="M6 15a2 2 0 1 1-2-2h2v2zm1 0a2 2 0 0 1 4 0v5a2 2 0 1 1-4 0v-5z" />
          <path fill="#36C5F0" d="M9 6a2 2 0 1 1 2-2v2H9zm0 1a2 2 0 0 1 0 4H4a2 2 0 1 1 0-4h5z" />
          <path fill="#2EB67D" d="M18 9a2 2 0 1 1 2 2h-2V9zm-1 0a2 2 0 0 1-4 0V4a2 2 0 1 1 4 0v5z" />
          <path fill="#ECB22E" d="M15 18a2 2 0 1 1-2 2v-2h2zm0-1a2 2 0 0 1 0-4h5a2 2 0 1 1 0 4h-5z" />
        </svg>
      </span>
    );
  }

  if (normalized === 'postgres-sql') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-sky-200 bg-sky-50 text-[#336791] dark:border-sky-800/50 dark:bg-sky-950/50 dark:text-sky-300 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" className={dim.svg}>
          <ellipse cx="12" cy="6" rx="7.5" ry="3" />
          <path d="M4.5 6v6c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3V6" />
          <path d="M4.5 12v6c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-6" />
        </svg>
      </span>
    );
  }

  if (normalized === 'puppeteer-browser' || normalized === 'playwright') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-300 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" className={dim.svg}>
          <rect x="3" y="4" width="18" height="15" rx="2.5" />
          <path d="M3 8.5h18" />
          <path d="M10.5 12l4.5 2-2 1 1 2.2-1.4.6-1-2.2-1.8 1.3.7-4.9z" fill="currentColor" stroke="none" />
        </svg>
      </span>
    );
  }

  if (normalized === 'filesystem') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" className={dim.svg}>
          <path d="M3 6.5A2.5 2.5 0 0 1 5.5 4h3.9l2 2.4h7.1A2.5 2.5 0 0 1 21 8.9v8.6a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11z" />
        </svg>
      </span>
    );
  }

  if (normalized === 'terminal-sandbox') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-slate-700 bg-slate-900 text-emerald-400 dark:border-slate-700 dark:bg-slate-950 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" className={dim.svg}>
          <path d="M5 8l4.5 4L5 16" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M12.5 16H19" strokeLinecap="round" />
        </svg>
      </span>
    );
  }

  if (normalized === 'memory-graph') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-violet-200 bg-violet-50 text-[#6D5DF6] dark:border-violet-800/60 dark:bg-violet-950/50 dark:text-[#A78BFA] ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={dim.svg}>
          <circle cx="6" cy="12" r="2.3" />
          <circle cx="17.5" cy="6.5" r="2.3" />
          <circle cx="17.5" cy="17.5" r="2.3" />
          <path d="M8.1 10.9l7.2-3.4M8.1 13.1l7.2 3.4" />
        </svg>
      </span>
    );
  }

  if (normalized === 'code-intel') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-cyan-200 bg-cyan-50 text-cyan-700 dark:border-cyan-800/60 dark:bg-cyan-950/40 dark:text-cyan-300 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={dim.svg}>
          <path d="M8.5 6.5L3.5 12l5 5.5M15.5 6.5L20.5 12l-5 5.5M13.5 5l-3 14" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }

  if (normalized === 'sequential-thinking') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-fuchsia-200 bg-fuchsia-50 text-fuchsia-700 dark:border-fuchsia-800/60 dark:bg-fuchsia-950/40 dark:text-fuchsia-300 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" className={dim.svg}>
          <rect x="3.5" y="4" width="6" height="5" rx="1.2" />
          <rect x="14.5" y="9.5" width="6" height="5" rx="1.2" />
          <rect x="3.5" y="15" width="6" height="5" rx="1.2" />
          <path d="M9.5 6.5h2.5v5.5h2.5M12 12v5.5H9.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }

  if (normalized === 'fetch-http') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-800/60 dark:bg-blue-950/40 dark:text-blue-300 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={dim.svg}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M3.8 12h16.4M12 3.5c2.4 2.4 3.6 5.2 3.6 8.5s-1.2 6.1-3.6 8.5c-2.4-2.4-3.6-5.2-3.6-8.5S9.6 5.9 12 3.5z" />
        </svg>
      </span>
    );
  }

  if (normalized === 'cursor' || normalized === 'vscode') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-800/60 dark:bg-sky-950/50 dark:text-sky-300 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" className={dim.svg}>
          <path d="M12 3l8.5 4.9v8.2L12 21l-8.5-4.9V7.9L12 3z" />
          <path d="M12 3v18M3.5 7.9L12 12.8l8.5-4.9" />
        </svg>
      </span>
    );
  }

  if (normalized === 'custom-bolt') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-amber-200 bg-amber-50 text-amber-600 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" className={dim.svg}>
          <path d="M13 2L4.5 13.5H11l-1 8.5L19.5 10.5H13V2z" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }

  if (normalized === 'custom-database') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-800/60 dark:bg-sky-950/40 dark:text-sky-300 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" className={dim.svg}>
          <ellipse cx="12" cy="6" rx="7.5" ry="3" />
          <path d="M4.5 6v6c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3V6" />
          <path d="M4.5 12v6c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-6" />
        </svg>
      </span>
    );
  }

  if (normalized === 'custom-cloud') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-cyan-200 bg-cyan-50 text-cyan-700 dark:border-cyan-800/60 dark:bg-cyan-950/40 dark:text-cyan-300 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" className={dim.svg}>
          <path d="M17.5 18H7a4 4 0 0 1-.5-7.97A5.5 5.5 0 0 1 17.2 8.7 3.8 3.8 0 0 1 17.5 18z" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }

  if (normalized === 'custom-globe') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-800/60 dark:bg-blue-950/40 dark:text-blue-300 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={dim.svg}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M3.8 12h16.4M12 3.5c2.4 2.4 3.6 5.2 3.6 8.5s-1.2 6.1-3.6 8.5c-2.4-2.4-3.6-5.2-3.6-8.5S9.6 5.9 12 3.5z" />
        </svg>
      </span>
    );
  }

  if (normalized === 'custom-terminal') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-slate-700 bg-slate-900 text-emerald-400 dark:border-slate-700 dark:bg-slate-950 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" className={dim.svg}>
          <path d="M5 8l4.5 4L5 16" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M12.5 16H19" strokeLinecap="round" />
        </svg>
      </span>
    );
  }

  if (normalized === 'custom-shield') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-300 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" className={dim.svg}>
          <path d="M12 3l7 3v5.5c0 4.6-3 8.5-7 9.8-4-1.3-7-5.2-7-9.8V6l7-3z" />
          <path d="M9.5 12.2l1.8 1.8 3.4-3.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }

  if (normalized === 'custom-bot') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-violet-200 bg-violet-50 text-[#6D5DF6] dark:border-violet-800/60 dark:bg-violet-950/40 dark:text-[#C4B5FD] ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" className={dim.svg}>
          <rect x="4" y="8" width="16" height="11" rx="3" />
          <path d="M12 4v4M9 13h.01M15 13h.01" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }

  if (normalized === 'custom-sparkles') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-fuchsia-200 bg-fuchsia-50 text-fuchsia-700 dark:border-fuchsia-800/60 dark:bg-fuchsia-950/40 dark:text-fuchsia-300 ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" className={dim.svg}>
          <path d="M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3z" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }

  if (normalized === 'universal' || normalized === 'custom' || normalized === 'pkce') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center border border-[#7C68EE]/25 bg-[#ECE8FF] text-[#5B49E6] dark:border-[#7C68EE]/40 dark:bg-[#7C68EE]/20 dark:text-[#C4B5FD] ${dim.box} ${className}`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" className={dim.svg}>
          <path d="M12 3l7 3v5.5c0 4.6-3 8.5-7 9.8-4-1.3-7-5.2-7-9.8V6l7-3z" />
          <path d="M9.5 12.2l1.8 1.8 3.4-3.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }

  // Default: cortex-backend & fallback Cortex Core icon
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center bg-gradient-to-br from-[#C4B5FD] via-[#9E8CFC] to-[#7C68EE] text-white shadow-2xs ${dim.box} ${className}`}
      aria-hidden="true"
    >
      <svg viewBox="0 0 24 24" fill="none" className={dim.svg}>
        <path d="M12 3v18M3 12h18" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" />
        <circle cx="12" cy="12" r="2.4" fill="currentColor" />
      </svg>
    </span>
  );
};
