import React, { useMemo } from 'react';
import type { User } from 'firebase/auth';
import {
  Compass,
  FolderOpen,
  History,
  Layers,
  LogIn,
  LogOut,
  MessageSquare,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Server,
  Settings,
  Sun,
  Terminal,
  Trash2,
  User as UserIcon,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import type { SessionState } from '../../shared/types.ts';
import { CortexLogoMark } from './CortexOrb.tsx';

export type SidebarTab =
  | 'chat'
  | 'explore'
  | 'terminal'
  | 'mcp'
  | 'library'
  | 'files'
  | 'history'
  | 'settings';

interface SidebarProps {
  sessions: SessionState[];
  activeSessionId: string;
  activeTab: SidebarTab;
  collapsed: boolean;
  mobileOpen: boolean;
  searchQuery: string;
  userName: string;
  authUser: User | null;
  darkMode: boolean;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  onToggleCollapse: () => void;
  onCloseMobile: () => void;
  onNewChat: () => void;
  onSelectSession: (id: string) => void;
  onDeleteSession: (id: string) => void;
  onSelectTab: (tab: SidebarTab) => void;
  onSearchChange: (q: string) => void;
  onEditUserName: () => void;
  onSignIn: () => void;
  onSignOut: () => void;
  onToggleDarkMode: () => void;
}

function getDateBucket(timestamp: number): string {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const oneDay = 24 * 60 * 60 * 1000;
  if (timestamp >= startOfToday) return 'Today';
  if (timestamp >= startOfToday - oneDay) return 'Yesterday';
  if (timestamp >= startOfToday - 7 * oneDay) return '7 days';
  return 'Older';
}

export const Sidebar: React.FC<SidebarProps> = ({
  sessions,
  activeSessionId,
  activeTab,
  collapsed,
  mobileOpen,
  searchQuery,
  userName,
  authUser,
  darkMode,
  searchInputRef,
  onToggleCollapse,
  onCloseMobile,
  onNewChat,
  onSelectSession,
  onDeleteSession,
  onSelectTab,
  onSearchChange,
  onEditUserName,
  onSignIn,
  onSignOut,
  onToggleDarkMode,
}) => {
  const filteredSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sessions.filter((s) => {
      if (!q) return true;
      if (s.title.toLowerCase().includes(q)) return true;
      return s.messages.some((m) => m.content.toLowerCase().includes(q));
    });
  }, [sessions, searchQuery]);

  const grouped = useMemo(() => {
    const order = ['Today', 'Yesterday', '7 days', 'Older'];
    const map = new Map<string, SessionState[]>();
    for (const label of order) map.set(label, []);
    for (const s of filteredSessions) {
      const bucket = getDateBucket(s.updatedAt);
      map.get(bucket)?.push(s);
    }
    return order
      .map((label) => ({ label, items: map.get(label) ?? [] }))
      .filter((g) => g.items.length > 0);
  }, [filteredSessions]);

  const navItems: Array<{
    id: SidebarTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    mobileOnly?: boolean;
  }> = [
    { id: 'mcp', label: 'MCP Hub', icon: Server },
    { id: 'chat', label: 'Chat', icon: MessageSquare, mobileOnly: true },
    { id: 'explore', label: 'Explore', icon: Compass },
    { id: 'terminal', label: 'Terminal', icon: Terminal },
    { id: 'library', label: 'Library', icon: Layers },
    { id: 'files', label: 'Files', icon: FolderOpen },
    { id: 'history', label: 'History', icon: History },
    { id: 'settings', label: 'Settings', icon: Settings },
  ];

  const renderPanelContent = (isMobileDrawer: boolean) => (
    <>
      {/* Brand header */}
      <div className="flex items-center justify-between px-4 pt-4 pb-3">
        <button
          type="button"
          onClick={() => {
            onSelectTab('mcp');
            if (isMobileDrawer) onCloseMobile();
          }}
          className="flex min-h-[44px] items-center gap-2.5 cursor-pointer"
        >
          <CortexLogoMark size={26} />
          <span className="font-display text-base font-semibold tracking-tight text-slate-900 dark:text-white">
            Cortex
          </span>
        </button>
        {isMobileDrawer ? (
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="Close navigation menu"
            className="flex h-11 w-11 items-center justify-center rounded-xl text-slate-500 hover:bg-slate-200/70 hover:text-slate-900 cursor-pointer dark:text-slate-400 dark:hover:bg-slate-800"
          >
            <X className="h-5 w-5" />
          </button>
        ) : (
          <button
            type="button"
            onClick={onToggleCollapse}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200/70 hover:text-slate-900 cursor-pointer dark:text-slate-400 dark:hover:bg-slate-800"
            title="Collapse sidebar"
          >
            <PanelLeftClose className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Primary New Chat + Search */}
      <div className="space-y-2.5 px-3.5 pb-3">
        <button
          type="button"
          onClick={() => {
            onNewChat();
            if (isMobileDrawer) onCloseMobile();
          }}
          className="flex min-h-[44px] md:min-h-0 w-full items-center justify-center gap-2 rounded-xl bg-[#111827] px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-slate-800 cursor-pointer dark:bg-[#7C68EE] dark:hover:bg-[#6B56E6]"
        >
          <Plus className="h-4 w-4" />
          <span>New chat</span>
        </button>

        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-slate-400" />
          <input
            ref={isMobileDrawer ? undefined : searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="Search chats"
            className="w-full rounded-xl border border-slate-200/90 bg-white py-2.5 md:py-2 pr-8 pl-8 text-base md:text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-800 dark:bg-[#161C2C] dark:text-slate-100"
          />
          <kbd className="pointer-events-none absolute right-2.5 hidden md:inline font-mono text-[10px] text-slate-400">
            ⌘K
          </kbd>
        </div>
      </div>

      {/* Navigation */}
      <nav aria-label="Workspace sections" className="space-y-0.5 px-2.5 pb-3">
        {navItems
          .filter((item) => isMobileDrawer || !item.mobileOnly)
          .map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  onSelectTab(item.id);
                  if (isMobileDrawer) onCloseMobile();
                }}
                className={`flex min-h-[44px] md:min-h-0 w-full items-center gap-2.5 rounded-xl md:rounded-lg px-3 md:px-2.5 py-2 text-sm md:text-[13px] font-medium transition-colors cursor-pointer ${
                  active
                    ? 'bg-white text-slate-900 shadow-2xs dark:bg-slate-800/80 dark:text-white'
                    : 'text-slate-600 hover:bg-slate-200/50 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/40 dark:hover:text-slate-100'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
      </nav>

      {/* Real Chat History */}
      <div className="flex-1 overflow-y-auto px-3 py-2 space-y-4">
        {grouped.map((group) => (
          <div key={group.label} className="space-y-1">
            <div className="px-2 text-[11px] font-medium text-slate-400 dark:text-slate-500">
              {group.label}
            </div>
            <div className="space-y-0.5">
              {group.items.map((s) => {
                const isSelected = activeTab === 'chat' && s.id === activeSessionId;
                return (
                  <div
                    key={s.id}
                    className={`group flex min-h-[44px] md:min-h-0 items-center justify-between gap-1.5 rounded-xl md:rounded-lg px-2.5 md:px-2 py-1.5 text-sm md:text-[12.5px] transition-colors ${
                      isSelected
                        ? 'bg-white font-medium text-slate-900 shadow-2xs dark:bg-slate-800 dark:text-white'
                        : 'text-slate-600 hover:bg-slate-200/50 dark:text-slate-400 dark:hover:bg-slate-800/40'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onSelectSession(s.id);
                        onSelectTab('chat');
                        if (isMobileDrawer) onCloseMobile();
                      }}
                      className="min-w-0 flex-1 truncate py-1 md:py-0 text-left cursor-pointer"
                    >
                      {s.title}
                    </button>
                    {sessions.length > 1 && (
                      <button
                        type="button"
                        onClick={() => onDeleteSession(s.id)}
                        className="flex h-9 w-9 md:h-auto md:w-auto items-center justify-center opacity-100 md:opacity-0 md:group-hover:opacity-100 rounded-lg md:rounded p-1 md:p-0.5 text-slate-400 hover:text-rose-600 cursor-pointer"
                        title="Delete chat"
                        aria-label={`Delete ${s.title}`}
                      >
                        <Trash2 className="h-3.5 w-3.5 md:h-3 md:w-3" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}

        {grouped.length === 0 && (
          <p className="px-2 text-xs text-slate-400 dark:text-slate-500">
            No matching chats.
          </p>
        )}
      </div>

      {/* Footer Account & Theme */}
      <div className="space-y-2 border-t border-slate-200/80 px-3.5 py-3 pb-safe dark:border-slate-800">
        {!authUser && (
          <button
            type="button"
            onClick={() => {
              onSignIn();
              if (isMobileDrawer) onCloseMobile();
            }}
            className="flex min-h-[44px] md:min-h-0 w-full items-center justify-center gap-1.5 rounded-xl md:rounded-lg border border-slate-200 bg-white px-2.5 py-2 md:py-1.5 text-xs font-medium text-slate-800 hover:border-[#8B7BF7] cursor-pointer dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
          >
            <LogIn className="h-3.5 w-3.5 text-[#7C68EE]" />
            <span>Sign in with Google</span>
          </button>
        )}

        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              onEditUserName();
              if (isMobileDrawer) onCloseMobile();
            }}
            className="flex min-h-[44px] md:min-h-0 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-1.5 py-1 text-left hover:bg-slate-200/50 cursor-pointer dark:hover:bg-slate-800/50"
            title={authUser ? 'Account profile' : 'Set your workspace display name'}
          >
            {authUser?.photoURL ? (
              <img
                src={authUser.photoURL}
                alt={authUser.displayName || 'User'}
                className="h-7 w-7 shrink-0 rounded-full object-cover"
                referrerPolicy="no-referrer"
              />
            ) : (
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#ECE8FF] text-[#6D5DF6] dark:bg-slate-800 dark:text-[#A78BFA]">
                <UserIcon className="h-3.5 w-3.5" />
              </span>
            )}
            <div className="min-w-0">
              <div className="truncate text-xs font-medium text-slate-900 dark:text-slate-100">
                {authUser?.displayName || userName || 'Local Workspace'}
              </div>
              <div className="truncate text-[11px] text-slate-400">
                {authUser?.email || (userName ? 'Personalized greeting' : 'Click to set name')}
              </div>
            </div>
          </button>

          <div className="flex items-center gap-1 shrink-0">
            {authUser && (
              <button
                type="button"
                onClick={onSignOut}
                className="flex h-10 w-10 md:h-auto md:w-auto items-center justify-center rounded-lg p-1.5 text-slate-500 hover:bg-slate-200/70 hover:text-rose-600 cursor-pointer dark:text-slate-400 dark:hover:bg-slate-800"
                title="Sign out"
              >
                <LogOut className="h-4 w-4 md:h-3.5 md:w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={onToggleDarkMode}
              className="flex h-10 w-10 md:h-auto md:w-auto items-center justify-center rounded-lg p-1.5 text-slate-500 hover:bg-slate-200/70 cursor-pointer dark:text-slate-400 dark:hover:bg-slate-800"
              title={darkMode ? 'Switch to Light theme' : 'Switch to Dark theme'}
            >
              {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </div>
    </>
  );

  return (
    <>
      {/* Desktop Sidebar */}
      {collapsed ? (
        <aside className="hidden md:flex w-14 shrink-0 flex-col items-center justify-between border-r border-slate-200/80 bg-[#F7F7F9] py-3.5 dark:border-slate-800 dark:bg-[#0F1420]">
          <div className="flex flex-col items-center gap-3">
            <button
              type="button"
              onClick={onToggleCollapse}
              className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200/70 hover:text-slate-900 cursor-pointer dark:text-slate-400 dark:hover:bg-slate-800"
              title="Expand sidebar"
            >
              <PanelLeftOpen className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={onNewChat}
              className="rounded-lg bg-[#111827] p-2 text-white hover:bg-slate-800 cursor-pointer dark:bg-[#7C68EE]"
              title="New chat"
            >
              <Plus className="h-4 w-4" />
            </button>
          </div>

          <div className="flex flex-col items-center gap-2">
            <button
              type="button"
              onClick={() => onSelectTab('settings')}
              className={`rounded-lg p-2 cursor-pointer ${
                activeTab === 'settings'
                  ? 'bg-white text-[#6D5DF6] shadow-2xs dark:bg-slate-800 dark:text-[#A78BFA]'
                  : 'text-slate-500 hover:bg-slate-200/70 dark:text-slate-400 dark:hover:bg-slate-800'
              }`}
              title="Settings"
            >
              <Settings className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={onToggleDarkMode}
              className="rounded-lg p-2 text-slate-500 hover:bg-slate-200/70 cursor-pointer dark:text-slate-400 dark:hover:bg-slate-800"
              title="Toggle theme"
            >
              {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </aside>
      ) : (
        <aside className="hidden md:flex w-[252px] shrink-0 flex-col border-r border-slate-200/80 bg-[#F7F7F9] dark:border-slate-800 dark:bg-[#0F1420]">
          {renderPanelContent(false)}
        </aside>
      )}

      {/* Mobile Slide-Over Drawer */}
      <AnimatePresence>
        {mobileOpen && (
          <div className="fixed inset-0 z-50 flex md:hidden">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.18 }}
              onClick={onCloseMobile}
              className="fixed inset-0 bg-slate-950/45 backdrop-blur-xs"
            />
            <motion.aside
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={{ type: 'spring', damping: 28, stiffness: 320 }}
              className="relative z-10 flex h-full w-[min(300px,84vw)] flex-col border-r border-slate-200 bg-[#F7F7F9] pt-safe shadow-2xl dark:border-slate-800 dark:bg-[#0F1420]"
            >
              {renderPanelContent(true)}
            </motion.aside>
          </div>
        )}
      </AnimatePresence>
    </>
  );
};
