import React from 'react';

export const CortexLogoMark: React.FC<{ size?: number }> = ({ size = 26 }) => (
  <span
    style={{ width: size, height: size }}
    className="inline-flex shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-[#C4B5FD] via-[#9E8CFC] to-[#7C68EE] text-white shadow-xs"
  >
    <svg
      width={Math.round(size * 0.56)}
      height={Math.round(size * 0.56)}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M12 3v18M3 12h18"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
      <circle cx="12" cy="12" r="2.2" fill="currentColor" />
    </svg>
  </span>
);

export const CortexOrb: React.FC = () => (
  <div className="relative flex h-20 w-20 items-center justify-center select-none" aria-hidden="true">
    <div className="absolute inset-0 rounded-full bg-gradient-to-tr from-[#DDD6FE] via-[#C4B5FD] to-[#A78BFA] opacity-75 blur-md" />
    <div className="relative h-16 w-16 rounded-full bg-gradient-to-br from-white/95 via-[#E9E2FF] to-[#B8A6FA] p-[2px] shadow-[0_8px_28px_rgba(139,92,246,0.22)]">
      <div className="h-full w-full rounded-full bg-[radial-gradient(circle_at_35%_30%,_#ffffff_0%,_#EFEAFF_45%,_#C4B5FD_88%,_#A78BFA_100%)] opacity-95" />
    </div>
  </div>
);
