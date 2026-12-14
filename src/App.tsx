import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import type {
  AccountApp,
  AdminStorageMode,
  AgentPresetId,
  CortexUserSettings,
  CustomPluginSpec,
  McpActivity,
  McpServerDefinition,
  McpTokenMeta,
  MemoryEntry,
  PermissionPreset,
  PresetDefinition,
  SavedPrompt,
  SessionState,
  StreamEvent,
  TerminalEntry,
  ToolCallRecord,
} from '../shared/types.ts';
import { FolderOpen, Menu, MessageSquare, Plus, Server, Terminal } from 'lucide-react';
import { ChatWorkspace } from './components/ChatWorkspace.tsx';
import { AdminStorageConsole } from './components/AdminStorageConsole.tsx';
import { CortexLogoMark } from './components/CortexOrb.tsx';
import { ExploreView } from './components/ExploreView.tsx';
import { FilesView } from './components/FilesView.tsx';
import { HistoryView } from './components/HistoryView.tsx';
import { LandingPage } from './components/LandingPage.tsx';
import { LibraryView } from './components/LibraryView.tsx';
import { McpHubView } from './components/McpHubView.tsx';
import { OAuthConsentView } from './components/OAuthConsentView.tsx';
import { SettingsView } from './components/SettingsView.tsx';
import { Sidebar, type SidebarTab } from './components/Sidebar.tsx';
import { TerminalView } from './components/TerminalView.tsx';
import {
  clearFirestoreQuotaExhausted,
  deleteAccountAppFromFirestore,
  deleteCloudMemoryFromFirestore,
  deleteSessionFromFirestore,
  FIRESTORE_UPGRADE_URL,
  getCurrentIdToken,
  googleSignIn,
  isFirestoreQuotaError,
  isFirestoreQuotaExhausted,
  listAccountAppsFromFirestore,
  listCloudMemoriesFromFirestore,
  listMcpActivitiesFromFirestore,
  listMcpTokenMetasFromFirestore,
  listSessionsFromFirestore,
  logout,
  onAuthChanged,
  revokeMcpTokenMetaInFirestore,
  saveAccountAppToFirestore,
  saveCloudMemoryToFirestore,
  saveMcpTokenMetaToFirestore,
  saveSessionToFirestore,
  subscribeFirestoreQuotaExhausted,
  subscribeToAccountApps,
  subscribeToMcpActivities,
  upsertUserProfile,
} from './lib/firebase.ts';

const SESSIONS_KEY = 'cortex_sessions_v1';
const MEMORY_KEY = 'cortex_global_memory_v1';
const PROMPTS_KEY = 'cortex_saved_prompts_v1';
const USER_NAME_KEY = 'cortex_user_name_v1';
const LOCAL_APPS_KEY = 'cortex_local_apps_v1';
const MCP_ACTIVITIES_KEY = 'cortex_mcp_activities_v1';
const USER_SETTINGS_KEY = 'cortex_user_settings_v1';

const DEFAULT_USER_SETTINGS: CortexUserSettings = {
  defaultPreset: 'standard',
  defaultPermission: 'auto',
  autoPollMcpApps: true,
  pollIntervalSec: 10,
  showToolTrajectories: true,
  compactSidebar: false,
};

function mergeSessionsList(incoming: SessionState[], existing: SessionState[]): SessionState[] {
  const byId = new Map<string, SessionState>();
  for (const s of existing) {
    if (s?.id) byId.set(s.id, s);
  }
  for (const s of incoming) {
    if (!s?.id) continue;
    const prev = byId.get(s.id);
    if (!prev) {
      byId.set(s.id, s);
      continue;
    }
    const prevRichness = prev.messages.length + prev.trajectory.length + Object.keys(prev.files ?? {}).length;
    const nextRichness = s.messages.length + s.trajectory.length + Object.keys(s.files ?? {}).length;
    if (s.updatedAt > prev.updatedAt || (nextRichness > prevRichness && s.updatedAt >= prev.updatedAt - 2000)) {
      byId.set(s.id, {
        ...s,
        checkpoints: s.checkpoints?.length ? s.checkpoints : prev.checkpoints ?? [],
      });
    }
  }
  return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

function mergeMcpActivitiesList(incoming: McpActivity[], existing: McpActivity[]): McpActivity[] {
  const byId = new Map<string, McpActivity>();
  for (const item of existing) {
    if (item?.id) byId.set(item.id, item);
  }
  for (const item of incoming) {
    if (item?.id) byId.set(item.id, item);
  }
  return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 80);
}

function computeSessionSaveSig(s: SessionState): string {
  const fileEntries = Object.entries(s.files ?? {});
  const totalFileChars = fileEntries.reduce((sum, [, f]) => sum + (f?.content?.length ?? 0), 0);
  const lastMsg = s.messages?.at(-1);
  return [
    s.title,
    s.presetId,
    s.permissionPreset,
    s.model,
    s.messages?.length ?? 0,
    lastMsg?.id ?? '',
    lastMsg?.content?.length ?? 0,
    s.trajectory?.length ?? 0,
    fileEntries.length,
    totalFileChars,
    (s.disabledTools ?? []).join(','),
  ].join('|');
}

interface PendingApprovalItem {
  approvalId: string;
  messageId: string;
  toolCall: ToolCallRecord;
}

export default function App() {
  const isOAuthAuthorizeRoute =
    typeof window !== 'undefined' && window.location.pathname === '/oauth/authorize';
  const isAdminStorageRoute =
    typeof window !== 'undefined' &&
    window.location.pathname.replace(/\/+$/, '') === '/settings/657';
  const [userSettings, setUserSettings] = useState<CortexUserSettings>(() => {
    try {
      const raw = localStorage.getItem(USER_SETTINGS_KEY);
      return raw ? { ...DEFAULT_USER_SETTINGS, ...(JSON.parse(raw) as Partial<CortexUserSettings>) } : DEFAULT_USER_SETTINGS;
    } catch {
      return DEFAULT_USER_SETTINGS;
    }
  });
  const [activeTab, setActiveTab] = useState<SidebarTab>('mcp');
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem(USER_SETTINGS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<CortexUserSettings>;
        return Boolean(parsed.compactSidebar);
      }
    } catch {
      // Ignore
    }
    return false;
  });
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [mobileKeyboardActive, setMobileKeyboardActive] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem('cortex_theme') === 'dark';
    } catch {
      return false;
    }
  });
  const [userName, setUserName] = useState<string>(() => {
    try {
      return localStorage.getItem(USER_NAME_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');

  const [authUser, setAuthUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authLoading, setAuthLoading] = useState(false);

  const [presets, setPresets] = useState<PresetDefinition[]>([]);
  const [sessions, setSessions] = useState<SessionState[]>(() => {
    try {
      const raw = localStorage.getItem(SESSIONS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as SessionState[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      }
    } catch {
      // Ignore parse error
    }
    return [];
  });
  const [activeSessionId, setActiveSessionId] = useState<string>('');
  const [globalMemory, setGlobalMemory] = useState<Record<string, MemoryEntry>>(() => {
    try {
      const raw = localStorage.getItem(MEMORY_KEY);
      return raw ? (JSON.parse(raw) as Record<string, MemoryEntry>) : {};
    } catch {
      return {};
    }
  });
  const [savedPrompts, setSavedPrompts] = useState<SavedPrompt[]>(() => {
    try {
      const raw = localStorage.getItem(PROMPTS_KEY);
      return raw ? (JSON.parse(raw) as SavedPrompt[]) : [];
    } catch {
      return [];
    }
  });

  const [mcpServers, setMcpServers] = useState<McpServerDefinition[]>([]);
  const [accountApps, setAccountApps] = useState<AccountApp[]>(() => {
    try {
      const raw = localStorage.getItem(LOCAL_APPS_KEY);
      return raw ? (JSON.parse(raw) as AccountApp[]) : [];
    } catch {
      return [];
    }
  });
  const [mcpTokens, setMcpTokens] = useState<McpTokenMeta[]>([]);
  const [mcpActivities, setMcpActivities] = useState<McpActivity[]>(() => {
    try {
      const raw = localStorage.getItem(MCP_ACTIVITIES_KEY);
      return raw ? (JSON.parse(raw) as McpActivity[]) : [];
    } catch {
      return [];
    }
  });
  const [newlyMintedToken, setNewlyMintedToken] = useState<string | null>(null);
  const [terminalLogs, setTerminalLogs] = useState<Record<string, TerminalEntry[]>>({});

  const [loading, setLoading] = useState(true);
  const [isRunning, setIsRunning] = useState(false);
  const [streamingContent, setStreamingContent] = useState('');
  const [liveToolCalls, setLiveToolCalls] = useState<ToolCallRecord[]>([]);
  const [pendingApproval, setPendingApproval] = useState<PendingApprovalItem | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [firestoreQuotaExceeded, setFirestoreQuotaExceeded] = useState<boolean>(() =>
    isFirestoreQuotaExhausted(),
  );
  const [quotaBannerDismissed, setQuotaBannerDismissed] = useState(false);
  const [backendStorageMode, setBackendStorageMode] = useState<AdminStorageMode>('device_primary');

  const searchInputRef = useRef<HTMLInputElement>(null);
  const lastSavedSessionSigRef = useRef<Record<string, string>>({});
  const prevAuthUidRef = useRef<string | null>(null);
  const activeSessionIdRef = useRef<string>(activeSessionId);
  const userNameRef = useRef<string>(userName);
  const accountAppsRef = useRef<AccountApp[]>(accountApps);
  const backendStorageModeRef = useRef<AdminStorageMode>(backendStorageMode);

  useEffect(() => {
    backendStorageModeRef.current = backendStorageMode;
  }, [backendStorageMode]);

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  useEffect(() => {
    userNameRef.current = userName;
  }, [userName]);

  useEffect(() => {
    accountAppsRef.current = accountApps;
  }, [accountApps]);

  useEffect(() => {
    return subscribeFirestoreQuotaExhausted((exhausted) => {
      setFirestoreQuotaExceeded(exhausted);
      if (exhausted) setQuotaBannerDismissed(false);
    });
  }, []);

  useEffect(() => {
    const hasRealApps = accountApps.some((a) => a?.id && a.id !== 'app_73375bfbaf');
    if (!hasRealApps) {
      fetch('/seed-projects.json')
        .then((res) => (res.ok ? (res.json() as Promise<{ apps?: AccountApp[] }>) : null))
        .then((data) => {
          if (data && Array.isArray(data.apps) && data.apps.length > 0) {
            setAccountApps((prev) => {
              const byId = new Map<string, AccountApp>();
              for (const a of data.apps ?? []) {
                if (a?.id) byId.set(a.id, a);
              }
              for (const a of prev) {
                if (a?.id) byId.set(a.id, a);
              }
              const combined = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
              try {
                localStorage.setItem(LOCAL_APPS_KEY, JSON.stringify(combined));
              } catch {
                // Ignore storage errors
              }
              return combined;
            });
          }
        })
        .catch(() => {});
    }
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    try {
      localStorage.setItem('cortex_theme', darkMode ? 'dark' : 'light');
    } catch {
      // Ignore storage errors
    }
  }, [darkMode]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSidebarCollapsed(false);
        setTimeout(() => searchInputRef.current?.focus(), 0);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'TEXTAREA' ||
          (target.tagName === 'INPUT' &&
            !['checkbox', 'radio', 'file', 'button', 'submit'].includes(
              (target as HTMLInputElement).type,
            )))
      ) {
        setMobileKeyboardActive(true);
      }
    };
    const onFocusOut = () => {
      setTimeout(() => {
        const active = document.activeElement as HTMLElement | null;
        const stillEditing =
          active &&
          (active.tagName === 'TEXTAREA' ||
            (active.tagName === 'INPUT' &&
              !['checkbox', 'radio', 'file', 'button', 'submit'].includes(
                (active as HTMLInputElement).type,
              )));
        if (!stillEditing) setMobileKeyboardActive(false);
      }, 120);
    };
    window.addEventListener('focusin', onFocusIn);
    window.addEventListener('focusout', onFocusOut);
    return () => {
      window.removeEventListener('focusin', onFocusIn);
      window.removeEventListener('focusout', onFocusOut);
    };
  }, []);

  useEffect(() => {
    if (sessions.length === 0) return;
    try {
      localStorage.setItem(SESSIONS_KEY, JSON.stringify(sessions));
    } catch {
      // Ignore quota errors
    }
  }, [sessions]);

  useEffect(() => {
    try {
      localStorage.setItem(MEMORY_KEY, JSON.stringify(globalMemory));
    } catch {
      // Ignore quota errors
    }
  }, [globalMemory]);

  useEffect(() => {
    try {
      localStorage.setItem(PROMPTS_KEY, JSON.stringify(savedPrompts));
    } catch {
      // Ignore quota errors
    }
  }, [savedPrompts]);

  useEffect(() => {
    if (accountApps.length === 0) return;
    try {
      localStorage.setItem(LOCAL_APPS_KEY, JSON.stringify(accountApps));
    } catch {
      // Ignore quota errors
    }
  }, [accountApps]);

  useEffect(() => {
    try {
      localStorage.setItem(MCP_ACTIVITIES_KEY, JSON.stringify(mcpActivities.slice(0, 60)));
    } catch {
      // Ignore quota errors
    }
  }, [mcpActivities]);

  const refreshMcpServers = useCallback(async (sessionId?: string) => {
    const token = await getCurrentIdToken();
    const res = await fetch(
      `/api/mcp/servers?sessionId=${encodeURIComponent(sessionId || 'ctx_default')}`,
      {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      },
    );
    if (res.ok) {
      const data = (await res.json()) as { servers?: McpServerDefinition[] };
      setMcpServers(data.servers ?? []);
    }
  }, []);

  const refreshMcpActivities = useCallback(async (user?: User | null) => {
    const targetUser = user ?? authUser;
    if (!targetUser) return;
    try {
      const idToken = await targetUser.getIdToken();
      const [fsActs, apiRes] = await Promise.all([
        listMcpActivitiesFromFirestore(targetUser.uid).catch(() => [] as McpActivity[]),
        fetch('/api/account/mcp-activities', {
          headers: { Authorization: `Bearer ${idToken}` },
        })
          .then((r) => (r.ok ? (r.json() as Promise<{ activities?: McpActivity[] }>) : { activities: [] }))
          .catch(() => ({ activities: [] as McpActivity[] })),
      ]);
      const combined = mergeMcpActivitiesList(fsActs, apiRes.activities ?? []);
      setMcpActivities((prev) => mergeMcpActivitiesList(combined, prev));
    } catch {
      // Ignore transient activity sync errors
    }
  }, [authUser]);

  const syncAccountData = useCallback(async (user: User) => {
    try {
      const idToken = await user.getIdToken();

      // Bridge user's Firebase tokens to the backend & detect active storage mode (device_primary vs dual_sync)
      let activeMode: AdminStorageMode = backendStorageModeRef.current;
      try {
        const bridgeRes = await fetch('/api/account/session-bridge', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            fbRefreshToken: user.refreshToken || undefined,
          }),
        });
        if (bridgeRes.ok) {
          const bridgeData = (await bridgeRes.json()) as { storageMode?: AdminStorageMode };
          if (bridgeData.storageMode) {
            activeMode = bridgeData.storageMode;
            setBackendStorageMode(bridgeData.storageMode);
          }
        }
      } catch {
        // Ignore transient bridge errors
      }

      if (activeMode !== 'device_primary' && !isFirestoreQuotaExhausted()) {
        await upsertUserProfile(user).catch(() => {});
      }

      const skipFsReads = activeMode === 'device_primary' || isFirestoreQuotaExhausted();

      const [
        fsApps,
        fsTokens,
        fsMemories,
        fsActivities,
        fsSessions,
        serverActsRes,
        serverSessionsRes,
      ] = await Promise.all([
        skipFsReads ? Promise.resolve([] as AccountApp[]) : listAccountAppsFromFirestore(user.uid).catch(() => [] as AccountApp[]),
        skipFsReads ? Promise.resolve([] as McpTokenMeta[]) : listMcpTokenMetasFromFirestore(user.uid).catch(() => [] as McpTokenMeta[]),
        skipFsReads ? Promise.resolve({} as Record<string, MemoryEntry>) : listCloudMemoriesFromFirestore(user.uid).catch(() => ({} as Record<string, MemoryEntry>)),
        skipFsReads ? Promise.resolve([] as McpActivity[]) : listMcpActivitiesFromFirestore(user.uid).catch(() => [] as McpActivity[]),
        skipFsReads ? Promise.resolve([] as SessionState[]) : listSessionsFromFirestore(user.uid).catch(() => [] as SessionState[]),
        fetch('/api/account/mcp-activities', {
          headers: { Authorization: `Bearer ${idToken}` },
        })
          .then((r) => (r.ok ? (r.json() as Promise<{ activities?: McpActivity[] }>) : { activities: [] }))
          .catch(() => ({ activities: [] as McpActivity[] })),
        fetch('/api/account/sessions', {
          headers: { Authorization: `Bearer ${idToken}` },
        })
          .then((r) => (r.ok ? (r.json() as Promise<{ sessions?: SessionState[] }>) : { sessions: [] }))
          .catch(() => ({ sessions: [] as SessionState[] })),
      ]);

      // Merge device/server sessions + Firestore sessions with local sessions
      const combinedSessions = mergeSessionsList(serverSessionsRes.sessions ?? [], fsSessions);
      if (combinedSessions.length > 0) {
        for (const s of combinedSessions) {
          lastSavedSessionSigRef.current[s.id] = computeSessionSaveSig(s);
        }
        setSessions((prev) => mergeSessionsList(combinedSessions, prev));
      }

      // Merge Firestore & server MCP activities
      const combinedActs = mergeMcpActivitiesList(fsActivities, serverActsRes.activities ?? []);
      if (combinedActs.length > 0) {
        setMcpActivities((prev) => mergeMcpActivitiesList(combinedActs, prev));
      }

      // Sync apps bidirectionally between device-backed backend and client
      const localNonDefaultApps = accountAppsRef.current.filter(
        (a) => a && a.id && a.id !== 'app_73375bfbaf',
      );
      const appsToSend = localNonDefaultApps.length > 0 ? localNonDefaultApps : fsApps;

      const syncRes = await fetch('/api/account/apps/sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ apps: appsToSend }),
      });
      if (syncRes.ok) {
        const synced = (await syncRes.json()) as {
          apps: AccountApp[];
          storageMode?: AdminStorageMode;
        };
        if (synced.storageMode) {
          setBackendStorageMode(synced.storageMode);
        }
        const mergedApps = new Map<string, AccountApp>();
        for (const app of localNonDefaultApps) {
          if (app?.id) mergedApps.set(app.id, app);
        }
        for (const app of synced.apps ?? []) {
          if (app?.id) {
            const existing = mergedApps.get(app.id);
            if (!existing || app.updatedAt >= existing.updatedAt) {
              mergedApps.set(app.id, app);
            }
          }
        }
        const finalApps = [...mergedApps.values()].sort((a, b) => b.updatedAt - a.updatedAt);
        setAccountApps(finalApps);
        try {
          localStorage.setItem(LOCAL_APPS_KEY, JSON.stringify(finalApps));
        } catch {
          // Ignore
        }
        if (activeMode !== 'device_primary' && !isFirestoreQuotaExhausted()) {
          const fsById = new Map(fsApps.map((a) => [a.id, a]));
          for (const app of finalApps) {
            const existing = fsById.get(app.id);
            const changed =
              !existing ||
              existing.name !== app.name ||
              existing.description !== app.description ||
              existing.entryFile !== app.entryFile ||
              JSON.stringify(existing.files ?? {}) !== JSON.stringify(app.files ?? {});
            if (changed) {
              await saveAccountAppToFirestore(user.uid, { ...app, ownerId: user.uid });
            }
          }
        }
      } else {
        const fallback = localNonDefaultApps.length > 0 ? localNonDefaultApps : fsApps;
        setAccountApps(fallback);
      }

      setMcpTokens(fsTokens);

      if (Object.keys(fsMemories).length > 0) {
        setGlobalMemory((prev) => ({ ...prev, ...fsMemories }));
        await fetch('/api/memory', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            key: Object.keys(fsMemories)[0],
            value: fsMemories[Object.keys(fsMemories)[0]].value,
            globalMemorySnapshot: fsMemories,
          }),
        });
      }
    } catch (err) {
      if (isFirestoreQuotaError(err)) {
        setFirestoreQuotaExceeded(true);
      } else {
        setErrorMessage(err instanceof Error ? err.message : 'Account sync failed');
      }
    }
  }, []);

  useEffect(() => {
    const unsub = onAuthChanged((user) => {
      const prevUid = prevAuthUidRef.current;
      prevAuthUidRef.current = user?.uid ?? null;
      setAuthUser(user);
      setAuthReady(true);
      if (user) {
        if (!prevUid) {
          setActiveTab('mcp');
        }
        if (user.displayName && !userNameRef.current) {
          setUserName(user.displayName);
        }
        if (!isOAuthAuthorizeRoute && prevUid !== user.uid) {
          void syncAccountData(user);
        }
      } else {
        setMcpTokens([]);
      }
      if (!isOAuthAuthorizeRoute) {
        void refreshMcpServers(activeSessionIdRef.current);
      }
    });
    return unsub;
  }, [isOAuthAuthorizeRoute, refreshMcpServers, syncAccountData]);

  // Real-time Firestore listeners (skipped when device_primary mode is active)
  useEffect(() => {
    if (!authUser || isOAuthAuthorizeRoute || backendStorageMode === 'device_primary') return;

    const unsubApps = subscribeToAccountApps(
      authUser.uid,
      (fsApps) => {
        setAccountApps((prev) => {
          const byId = new Map<string, AccountApp>();
          for (const a of prev) byId.set(a.id, a);
          for (const a of fsApps) {
            const cur = byId.get(a.id);
            if (!cur || a.updatedAt >= cur.updatedAt) {
              byId.set(a.id, a);
            }
          }
          const merged = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
          try {
            localStorage.setItem(LOCAL_APPS_KEY, JSON.stringify(merged));
          } catch {
            // Ignore
          }
          return merged;
        });
      },
      (err) => {
        console.error('Realtime apps subscription error:', err.message);
      },
    );

    const unsubActs = subscribeToMcpActivities(
      authUser.uid,
      (fsActs) => {
        setMcpActivities((prev) => mergeMcpActivitiesList(fsActs, prev));
      },
      (err) => {
        console.error('Realtime MCP activities subscription error:', err.message);
      },
    );

    return () => {
      unsubApps();
      unsubActs();
    };
  }, [authUser, backendStorageMode, isOAuthAuthorizeRoute]);

  // Live HTTP sync for external MCP projects & activities (works in ALL storage modes including device_primary)
  useEffect(() => {
    if (!authUser || isOAuthAuthorizeRoute) return;

    const pollNow = () => {
      if (document.visibilityState === 'hidden') return;
      void (async () => {
        try {
          const idToken = await authUser.getIdToken();
          const [appsRes, actsRes] = await Promise.all([
            fetch('/api/account/apps', { headers: { Authorization: `Bearer ${idToken}` } }),
            fetch('/api/account/mcp-activities', { headers: { Authorization: `Bearer ${idToken}` } }),
          ]);
          if (appsRes.ok) {
            const d = (await appsRes.json()) as { apps?: AccountApp[] };
            if (Array.isArray(d.apps)) {
              setAccountApps((prev) => {
                const byId = new Map<string, AccountApp>();
                for (const a of prev) byId.set(a.id, a);
                for (const a of d.apps ?? []) {
                  const cur = byId.get(a.id);
                  if (!cur || a.updatedAt >= cur.updatedAt) byId.set(a.id, a);
                }
                const merged = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
                try {
                  localStorage.setItem(LOCAL_APPS_KEY, JSON.stringify(merged));
                } catch {
                  // Ignore
                }
                return merged;
              });
            }
          }
          if (actsRes.ok) {
            const d = (await actsRes.json()) as { activities?: McpActivity[] };
            if (Array.isArray(d.activities)) {
              setMcpActivities((prev) => mergeMcpActivitiesList(d.activities ?? [], prev));
            }
          }
        } catch {
          // Ignore focus/poll background sync errors
        }
      })();
    };

    window.addEventListener('focus', pollNow);
    document.addEventListener('visibilitychange', pollNow);

    const intervalMs = Math.max(5000, (userSettings.pollIntervalSec || 10) * 1000);
    const shouldInterval =
      userSettings.autoPollMcpApps &&
      (activeTab === 'mcp' || activeTab === 'history' || activeTab === 'settings');
    const timer = shouldInterval ? setInterval(pollNow, intervalMs) : null;

    return () => {
      window.removeEventListener('focus', pollNow);
      document.removeEventListener('visibilitychange', pollNow);
      if (timer) clearInterval(timer);
    };
  }, [
    activeTab,
    authUser,
    isOAuthAuthorizeRoute,
    userSettings.autoPollMcpApps,
    userSettings.pollIntervalSec,
  ]);

  useEffect(() => {
    if (isOAuthAuthorizeRoute) {
      setLoading(false);
      return;
    }
    async function bootstrap() {
      try {
        const [presetRes, sessionRes] = await Promise.all([
          fetch('/api/presets').then((r) => r.json() as Promise<{ presets: PresetDefinition[] }>),
          fetch('/api/sessions').then(
            (r) =>
              r.json() as Promise<{
                sessions: SessionState[];
                globalMemory?: Record<string, MemoryEntry>;
              }>,
          ),
        ]);

        setPresets(presetRes.presets ?? []);

        let loadedSessions = sessionRes.sessions ?? [];
        try {
          const cachedRaw = localStorage.getItem(SESSIONS_KEY);
          if (cachedRaw) {
            const cached = JSON.parse(cachedRaw) as SessionState[];
            if (Array.isArray(cached) && cached.length > 0) {
              loadedSessions = mergeSessionsList(loadedSessions, cached);
            }
          }
        } catch {
          // Ignore invalid cache
        }

        if (sessionRes.globalMemory && Object.keys(sessionRes.globalMemory).length > 0) {
          setGlobalMemory((prev) => ({ ...prev, ...sessionRes.globalMemory }));
        }

        const hydrated = loadedSessions.map((s) => ({ ...s, checkpoints: s.checkpoints ?? [] }));
        setSessions(hydrated);
        if (hydrated.length > 0) {
          setActiveSessionId(hydrated[0].id);
          void refreshMcpServers(hydrated[0].id);
        }
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Failed to initialize Cortex.');
      } finally {
        setLoading(false);
      }
    }
    void bootstrap();
  }, [isOAuthAuthorizeRoute, refreshMcpServers]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? sessions[0],
    [sessions, activeSessionId],
  );

  // Debounced auto-save of active session history (to Device Backend Storage and/or Firestore)
  useEffect(() => {
    if (!authUser || !activeSession || isRunning || isOAuthAuthorizeRoute) {
      return;
    }
    const hasContent =
      activeSession.messages.length > 0 ||
      activeSession.trajectory.length > 0 ||
      Object.keys(activeSession.files ?? {}).length > 0;
    if (!hasContent) return;

    const sig = computeSessionSaveSig(activeSession);
    if (lastSavedSessionSigRef.current[activeSession.id] === sig) return;

    const timer = setTimeout(() => {
      lastSavedSessionSigRef.current[activeSession.id] = sig;
      void (async () => {
        try {
          const idToken = await authUser.getIdToken();
          await fetch('/api/account/sessions/sync', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({ sessions: [activeSession] }),
          });
        } catch {
          // Ignore transient device sync errors
        }
        if (backendStorageMode !== 'device_primary' && !firestoreQuotaExceeded) {
          void saveSessionToFirestore(authUser.uid, activeSession).catch((err) => {
            if (!isFirestoreQuotaError(err)) {
              console.error('Session auto-save failed:', err);
            }
          });
        }
      })();
    }, 3500);

    return () => clearTimeout(timer);
  }, [activeSession, authUser, backendStorageMode, firestoreQuotaExceeded, isOAuthAuthorizeRoute, isRunning]);

  const replaceSession = useCallback((updated: SessionState) => {
    setSessions((prev) => {
      const idx = prev.findIndex((s) => s.id === updated.id);
      if (idx === -1) return [updated, ...prev];
      const next = [...prev];
      next[idx] = updated;
      return next;
    });
  }, []);

  const mutateActiveSession = useCallback(
    (updater: (session: SessionState) => SessionState) => {
      if (!activeSession) return;
      setSessions((prev) => prev.map((s) => (s.id === activeSession.id ? updater(s) : s)));
    },
    [activeSession],
  );

  const handleSignIn = async () => {
    setAuthLoading(true);
    setErrorMessage(null);
    try {
      await googleSignIn();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Google Sign-In failed');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleSignOut = async () => {
    await logout();
    setNewlyMintedToken(null);
    void refreshMcpServers(activeSession?.id);
  };

  const handleUpdateUserSettings = (patch: Partial<CortexUserSettings>) => {
    setUserSettings((prev) => {
      const next = { ...prev, ...patch };
      try {
        localStorage.setItem(USER_SETTINGS_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage error
      }
      if (typeof patch.compactSidebar === 'boolean') {
        setSidebarCollapsed(patch.compactSidebar);
      }
      return next;
    });
  };

  const handleNewChat = async () => {
    const res = await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        presetId: activeSession?.presetId ?? userSettings.defaultPreset,
        permissionPreset: activeSession?.permissionPreset ?? userSettings.defaultPermission,
      }),
    });
    const data = (await res.json()) as { session: SessionState };
    setSessions((prev) => [data.session, ...prev]);
    setActiveSessionId(data.session.id);
    setActiveTab('chat');
    setErrorMessage(null);
  };

  const handleDeleteSession = async (id: string) => {
    await fetch(`/api/sessions/${id}`, { method: 'DELETE' });
    if (authUser) {
      const idToken = await authUser.getIdToken().catch(() => null);
      if (idToken) {
        void fetch(`/api/account/sessions/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${idToken}` },
        }).catch(() => {});
      }
      if (backendStorageMode !== 'device_primary' && !isFirestoreQuotaExhausted()) {
        void deleteSessionFromFirestore(authUser.uid, id).catch(() => {});
      }
    }
    setSessions((prev) => {
      const remaining = prev.filter((s) => s.id !== id);
      if (id === activeSessionId && remaining.length > 0) {
        setActiveSessionId(remaining[0].id);
      }
      return remaining;
    });
  };

  const handleUpdatePreset = async (presetId: AgentPresetId) => {
    if (!activeSession) return;
    const res = await fetch(`/api/sessions/${activeSession.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ presetId, snapshot: activeSession }),
    });
    const data = (await res.json()) as { session: SessionState };
    replaceSession(data.session);
  };

  const handleUpdatePermission = async (permissionPreset: PermissionPreset) => {
    if (!activeSession) return;
    const res = await fetch(`/api/sessions/${activeSession.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissionPreset, snapshot: activeSession }),
    });
    const data = (await res.json()) as { session: SessionState };
    replaceSession(data.session);
  };

  const handleToggleTool = async (toolName: string) => {
    if (!activeSession) return;
    const exists = activeSession.disabledTools.includes(toolName);
    const disabledTools = exists
      ? activeSession.disabledTools.filter((t) => t !== toolName)
      : [...activeSession.disabledTools, toolName];
    const res = await fetch(`/api/sessions/${activeSession.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ disabledTools, snapshot: activeSession }),
    });
    const data = (await res.json()) as { session: SessionState };
    replaceSession(data.session);
  };

  const handleSaveFile = async (path: string, content: string) => {
    if (!activeSession) return;
    const res = await fetch(`/api/sessions/${activeSession.id}/files`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, content, snapshot: activeSession }),
    });
    const data = (await res.json()) as { files: SessionState['files'] };
    mutateActiveSession((s) => ({ ...s, files: data.files }));
  };

  const handleDeleteFile = async (path: string) => {
    if (!activeSession) return;
    const res = await fetch(
      `/api/sessions/${activeSession.id}/files?path=${encodeURIComponent(path)}`,
      { method: 'DELETE' },
    );
    const data = (await res.json()) as { files: SessionState['files'] };
    mutateActiveSession((s) => ({ ...s, files: data.files }));
  };

  const handleCreateCheckpoint = async (name: string, description = '') => {
    if (!activeSession) return;
    const res = await fetch(`/api/sessions/${activeSession.id}/checkpoints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, description, snapshot: activeSession }),
    });
    const data = (await res.json()) as { checkpoints: SessionState['checkpoints'] };
    mutateActiveSession((s) => ({ ...s, checkpoints: data.checkpoints ?? s.checkpoints }));
  };

  const handleRestoreCheckpoint = async (cpId: string) => {
    if (!activeSession) return;
    const res = await fetch(`/api/sessions/${activeSession.id}/checkpoints/${cpId}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshot: activeSession }),
    });
    const data = (await res.json()) as {
      files: SessionState['files'];
      checkpoints: SessionState['checkpoints'];
    };
    mutateActiveSession((s) => ({
      ...s,
      files: data.files ?? s.files,
      checkpoints: data.checkpoints ?? s.checkpoints,
    }));
  };

  const handleSaveMemory = async (key: string, value: string, scope: 'global' | 'session') => {
    if (!activeSession) return;
    const res = await fetch(`/api/sessions/${activeSession.id}/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key,
        value,
        scope,
        snapshot: activeSession,
        globalMemorySnapshot: globalMemory,
      }),
    });
    const data = (await res.json()) as {
      memory: SessionState['memory'];
      globalMemory: Record<string, MemoryEntry>;
    };
    mutateActiveSession((s) => ({ ...s, memory: data.memory }));
    setGlobalMemory(data.globalMemory);

    if (scope === 'global' && authUser && data.globalMemory[key] && !isFirestoreQuotaExhausted()) {
      void saveCloudMemoryToFirestore(authUser.uid, data.globalMemory[key]).catch(() => {});
    }
  };

  const handleDeleteMemory = async (key: string, scope: 'global' | 'session') => {
    if (!activeSession) return;
    const res = await fetch(`/api/sessions/${activeSession.id}/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key,
        scope,
        remove: true,
        snapshot: activeSession,
        globalMemorySnapshot: globalMemory,
      }),
    });
    const data = (await res.json()) as {
      memory: SessionState['memory'];
      globalMemory: Record<string, MemoryEntry>;
    };
    mutateActiveSession((s) => ({ ...s, memory: data.memory }));
    setGlobalMemory(data.globalMemory);

    if (scope === 'global' && authUser && !isFirestoreQuotaExhausted()) {
      void deleteCloudMemoryFromFirestore(authUser.uid, key).catch(() => {});
    }
  };

  const handleMountCustomPlugin = async (plugin: CustomPluginSpec) => {
    if (!activeSession) return;
    const res = await fetch(`/api/sessions/${activeSession.id}/plugins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plugin, snapshot: activeSession }),
    });
    const data = (await res.json()) as { session: SessionState };
    replaceSession(data.session);
  };

  const handleToggleCustomPlugin = async (pluginId: string, enabled: boolean) => {
    if (!activeSession) return;
    const res = await fetch(
      `/api/sessions/${activeSession.id}/plugins/${encodeURIComponent(pluginId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled, snapshot: activeSession }),
      },
    );
    const data = (await res.json()) as { session: SessionState };
    replaceSession(data.session);
  };

  const handleRemoveCustomPlugin = async (pluginId: string) => {
    if (!activeSession) return;
    const res = await fetch(
      `/api/sessions/${activeSession.id}/plugins/${encodeURIComponent(pluginId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ remove: true, snapshot: activeSession }),
      },
    );
    const data = (await res.json()) as { session: SessionState };
    replaceSession(data.session);
  };

  const handleSavePrompt = (title: string, content: string) => {
    setSavedPrompts((prev) => [
      { id: `pmt_${Date.now()}`, title, content, createdAt: Date.now() },
      ...prev,
    ]);
  };

  const handleDeletePrompt = (id: string) => {
    setSavedPrompts((prev) => prev.filter((p) => p.id !== id));
  };

  const handleExecuteTerminalCommand = async (command: string): Promise<TerminalEntry> => {
    if (!activeSession) {
      throw new Error('No active session');
    }
    const res = await fetch(`/api/sessions/${activeSession.id}/terminal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command, snapshot: activeSession }),
    });
    const data = (await res.json()) as {
      entry: TerminalEntry;
      files: SessionState['files'];
    };
    setTerminalLogs((prev) => ({
      ...prev,
      [activeSession.id]: [...(prev[activeSession.id] ?? []), data.entry].slice(-100),
    }));
    if (data.files) {
      mutateActiveSession((s) => ({ ...s, files: data.files }));
    }
    return data.entry;
  };

  const handleToggleMcpServer = async (serverId: string, connected: boolean) => {
    if (!activeSession) return;
    const idToken = await getCurrentIdToken();
    const res = await fetch(`/api/mcp/servers/${encodeURIComponent(serverId)}/toggle`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
      },
      body: JSON.stringify({ connected, snapshot: activeSession }),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        connectedMcpServers: string[];
        servers: McpServerDefinition[];
      };
      setMcpServers(data.servers);
      mutateActiveSession((s) => ({ ...s, connectedMcpServers: data.connectedMcpServers }));
    }
  };

  const handleInvokeMcpServerTool = async (
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
  ) => {
    if (!activeSession) return null;
    const idToken = await getCurrentIdToken();
    const res = await fetch(`/api/mcp/servers/${encodeURIComponent(serverId)}/invoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
      },
      body: JSON.stringify({
        toolName,
        args,
        sessionId: activeSession.id,
        snapshot: activeSession,
      }),
    });
    const data = (await res.json()) as {
      result: unknown;
      files?: SessionState['files'];
    };
    if (data.files) {
      mutateActiveSession((s) => ({ ...s, files: data.files ?? s.files }));
    }
    return data.result;
  };

  const handleCreateMcpToken = async (
    label: string,
    clientTarget: 'gemini' | 'gpt' | 'claude' | 'universal',
  ) => {
    if (!authUser) return;
    const idToken = await authUser.getIdToken();
    const res = await fetch('/api/account/mcp-tokens', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        label,
        clientTarget,
        fbRefreshToken: authUser.refreshToken || undefined,
      }),
    });
    if (!res.ok) {
      const err = (await res.json()) as { error?: string };
      throw new Error(err.error || 'Failed to create token');
    }
    const data = (await res.json()) as { token: string; meta: McpTokenMeta };
    if (backendStorageMode !== 'device_primary' && !isFirestoreQuotaExhausted()) {
      await saveMcpTokenMetaToFirestore(authUser.uid, data.meta).catch(() => {});
    }
    setNewlyMintedToken(data.token);
    setMcpTokens((prev) => [data.meta, ...prev]);
  };

  const handleRevokeMcpToken = async (tokenId: string) => {
    if (!authUser) return;
    const idToken = await authUser.getIdToken();
    await fetch(`/api/account/mcp-tokens/${encodeURIComponent(tokenId)}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (backendStorageMode !== 'device_primary' && !isFirestoreQuotaExhausted()) {
      await revokeMcpTokenMetaInFirestore(authUser.uid, tokenId).catch(() => {});
    }
    setMcpTokens((prev) => prev.map((t) => (t.id === tokenId ? { ...t, revoked: true } : t)));
  };

  const handleSaveWorkspaceAsApp = async (name: string, description: string) => {
    if (!activeSession) return;
    const id = `app_${Date.now().toString(36)}`;
    const entryFile =
      Object.keys(activeSession.files).find((p) => p === 'index.html' || p === 'src/App.tsx') ||
      Object.keys(activeSession.files)[0] ||
      'index.html';
    const appRecord: AccountApp = {
      id,
      ownerId: authUser?.uid || 'local_workspace',
      name,
      description,
      entryFile,
      source: 'manual',
      files: activeSession.files,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    setAccountApps((prev) => [appRecord, ...prev]);
    if (authUser) {
      const idToken = await authUser.getIdToken();
      await fetch('/api/account/apps/sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ apps: [appRecord] }),
      });
      if (backendStorageMode !== 'device_primary' && !isFirestoreQuotaExhausted()) {
        await saveAccountAppToFirestore(authUser.uid, appRecord).catch(() => {});
      }
    }
  };

  const handleOpenAppInWorkspace = async (app: AccountApp) => {
    if (!activeSession) return;
    for (const file of Object.values(app.files)) {
      await handleSaveFile(file.path, file.content);
    }
    setActiveTab('files');
  };

  const handleDeleteApp = async (appId: string) => {
    setAccountApps((prev) => prev.filter((a) => a.id !== appId));
    if (authUser) {
      const idToken = await authUser.getIdToken();
      await fetch(`/api/account/apps/${encodeURIComponent(appId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (backendStorageMode !== 'device_primary' && !isFirestoreQuotaExhausted()) {
        await deleteAccountAppFromFirestore(authUser.uid, appId).catch(() => {});
      }
    }
  };

  const handleSyncAccountApps = async () => {
    if (!authUser) return;
    try {
      const idToken = await authUser.getIdToken();
      const res = await fetch('/api/account/apps', {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (res.ok) {
        const data = (await res.json()) as { apps: AccountApp[] };
        if (Array.isArray(data.apps)) {
          const prevById = new Map(accountAppsRef.current.map((a) => [a.id, a]));
          setAccountApps(data.apps);
          if (backendStorageMode !== 'device_primary' && !isFirestoreQuotaExhausted()) {
            for (const app of data.apps) {
              const prev = prevById.get(app.id);
              const changed =
                !prev ||
                prev.name !== app.name ||
                prev.description !== app.description ||
                prev.entryFile !== app.entryFile ||
                JSON.stringify(prev.files ?? {}) !== JSON.stringify(app.files ?? {});
              if (changed) {
                await saveAccountAppToFirestore(authUser.uid, { ...app, ownerId: authUser.uid });
              }
            }
          }
        }
      }
    } catch (err) {
      if (isFirestoreQuotaError(err)) {
        setFirestoreQuotaExceeded(true);
      } else {
        setErrorMessage(err instanceof Error ? err.message : 'Sync failed');
      }
    }
  };

  const handleSendPrompt = async (
    prompt: string,
    options?: { deeperResearch?: boolean },
  ) => {
    if (!activeSession || isRunning) return;
    setErrorMessage(null);
    setIsRunning(true);
    setStreamingContent('');
    setLiveToolCalls([]);
    setPendingApproval(null);

    try {
      const idToken = await getCurrentIdToken();
      const response = await fetch(`/api/sessions/${activeSession.id}/run`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
        },
        body: JSON.stringify({
          prompt,
          deeperResearch: Boolean(options?.deeperResearch),
          snapshot: activeSession,
          globalMemorySnapshot: globalMemory,
        }),
      });

      if (!response.ok || !response.body) {
        throw new Error(`Request failed with status ${response.status}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const chunks = buffer.split('\n\n');
        buffer = chunks.pop() ?? '';

        for (const chunk of chunks) {
          const line = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (!line) continue;

          const event = JSON.parse(line.slice(6)) as StreamEvent;
          switch (event.type) {
            case 'turn/start':
              mutateActiveSession((s) => ({
                ...s,
                title: s.title === 'New chat' ? event.userMessage.content.slice(0, 48) : s.title,
                messages: [...s.messages, event.userMessage],
              }));
              break;
            case 'context/assembled':
              mutateActiveSession((s) => ({
                ...s,
                lastPromptAssembly: event.assembly,
              }));
              break;
            case 'trajectory/event':
              mutateActiveSession((s) => ({
                ...s,
                trajectory: [...s.trajectory, event.event].slice(-160),
              }));
              break;
            case 'assistant/delta':
              setStreamingContent(event.accumulated);
              break;
            case 'tool/call':
              setStreamingContent('');
              setLiveToolCalls((prev) => [...prev, event.toolCall]);
              break;
            case 'tool/approval-required':
              setPendingApproval({
                approvalId: event.approvalId,
                messageId: event.messageId,
                toolCall: event.toolCall,
              });
              setLiveToolCalls((prev) =>
                prev.map((tc) => (tc.id === event.toolCall.id ? event.toolCall : tc)),
              );
              break;
            case 'tool/result':
              setPendingApproval((cur) => (cur?.toolCall.id === event.toolCall.id ? null : cur));
              setLiveToolCalls((prev) =>
                prev.map((tc) => (tc.id === event.toolCall.id ? event.toolCall : tc)),
              );
              break;
            case 'workspace/update':
              mutateActiveSession((s) => ({
                ...s,
                files: event.files,
                checkpoints: event.checkpoints ?? s.checkpoints ?? [],
              }));
              break;
            case 'account/app-saved':
              setAccountApps((prev) => [
                event.app,
                ...prev.filter((a) => a.id !== event.app.id),
              ]);
              if (authUser && backendStorageModeRef.current !== 'device_primary' && !isFirestoreQuotaExhausted()) {
                void saveAccountAppToFirestore(authUser.uid, {
                  ...event.app,
                  ownerId: authUser.uid,
                }).catch(() => {});
              }
              break;
            case 'todo/update':
              mutateActiveSession((s) => ({ ...s, todos: event.todos }));
              break;
            case 'plan/update':
              mutateActiveSession((s) => ({ ...s, plan: event.plan }));
              break;
            case 'memory/update':
              mutateActiveSession((s) => ({ ...s, memory: event.memory }));
              if (event.globalMemory) {
                setGlobalMemory(event.globalMemory);
              }
              break;
            case 'cordis/update':
              mutateActiveSession((s) => ({
                ...s,
                plugins: event.plugins,
                customPlugins: event.customPlugins,
              }));
              break;
            case 'assistant/message':
              setStreamingContent('');
              setLiveToolCalls([]);
              mutateActiveSession((s) => ({
                ...s,
                messages: [...s.messages, event.message],
              }));
              break;
            case 'turn/end':
              lastSavedSessionSigRef.current[event.session.id] = computeSessionSaveSig(event.session);
              replaceSession(event.session);
              if (authUser) {
                void authUser
                  .getIdToken()
                  .then((tok) =>
                    fetch('/api/account/sessions/sync', {
                      method: 'POST',
                      headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${tok}`,
                      },
                      body: JSON.stringify({ sessions: [event.session] }),
                    }),
                  )
                  .catch(() => {});
                if (backendStorageModeRef.current !== 'device_primary' && !isFirestoreQuotaExhausted()) {
                  void saveSessionToFirestore(authUser.uid, event.session).catch(() => {});
                }
              }
              break;
            case 'error':
              setErrorMessage(event.message);
              break;
          }
        }
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Agent run failed');
    } finally {
      setIsRunning(false);
      setStreamingContent('');
      setPendingApproval(null);
    }
  };

  const handleCancelRun = async () => {
    if (!activeSession) return;
    await fetch(`/api/sessions/${activeSession.id}/cancel`, { method: 'POST' });
  };

  const handleApproveTool = async (approvalId: string, approved: boolean) => {
    if (!activeSession) return;
    await fetch(`/api/sessions/${activeSession.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approvalId, approved }),
    });
  };

  const handleClearChat = () => {
    mutateActiveSession((s) => ({
      ...s,
      title: 'New chat',
      messages: [],
      todos: [],
      plan: {
        active: false,
        title: '',
        summary: '',
        steps: [],
        approved: false,
        updatedAt: Date.now(),
      },
      trajectory: [],
      lastPromptAssembly: null,
    }));
  };

  if (isOAuthAuthorizeRoute) {
    return (
      <OAuthConsentView
        authUser={authUser}
        authLoading={authLoading}
        onSignIn={handleSignIn}
        onSignOut={handleSignOut}
      />
    );
  }

  if (isAdminStorageRoute) {
    return (
      <AdminStorageConsole
        authUser={authUser}
        authReady={authReady}
        authLoading={authLoading}
        darkMode={darkMode}
        onSignIn={handleSignIn}
        onSignOut={handleSignOut}
        onToggleDarkMode={() => setDarkMode((d) => !d)}
      />
    );
  }

  if (!authReady) {
    return (
      <div className="flex h-full items-center justify-center bg-[#F5F5F7] text-sm text-slate-500 dark:bg-[#0B0F17] dark:text-slate-400">
        Loading Cortex...
      </div>
    );
  }

  if (!authUser) {
    return (
      <LandingPage
        authLoading={authLoading}
        errorMessage={errorMessage}
        darkMode={darkMode}
        onSignIn={handleSignIn}
        onToggleDarkMode={() => setDarkMode((d) => !d)}
      />
    );
  }

  if (loading || !activeSession) {
    return (
      <div className="flex h-full items-center justify-center bg-[#F5F5F7] text-sm text-slate-500 dark:bg-[#0B0F17] dark:text-slate-400">
        Loading Cortex workspace...
      </div>
    );
  }

  const connectedMcpCount = mcpServers.filter((s) => s.connected).length;

  const mobileTabLabels: Record<SidebarTab, string> = {
    chat: 'Cortex',
    explore: 'Explore',
    terminal: 'Terminal',
    mcp: 'MCP Hub',
    library: 'Library',
    files: 'Files',
    history: 'History',
    settings: 'Settings',
  };

  return (
    <div className="flex h-dvh w-full bg-gradient-to-br from-[#EFEAF9] via-[#F5F5F7] to-[#EAE7F5] p-0 md:p-3 dark:from-[#080B12] dark:via-[#0B0F17] dark:to-[#0E1120]">
      <div className="flex min-h-0 flex-1 overflow-hidden bg-white md:rounded-2xl md:border md:border-slate-200/80 md:shadow-[0_12px_40px_rgba(15,23,42,0.08)] dark:bg-[#0B0F17] dark:md:border-slate-800">
        <Sidebar
          sessions={sessions}
          activeSessionId={activeSession.id}
          activeTab={activeTab}
          collapsed={sidebarCollapsed}
          mobileOpen={mobileMenuOpen}
          searchQuery={searchQuery}
          userName={userName}
          authUser={authUser}
          darkMode={darkMode}
          searchInputRef={searchInputRef}
          onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
          onCloseMobile={() => setMobileMenuOpen(false)}
          onNewChat={() => void handleNewChat()}
          onSelectSession={setActiveSessionId}
          onDeleteSession={(id) => void handleDeleteSession(id)}
          onSelectTab={setActiveTab}
          onSearchChange={setSearchQuery}
          onEditUserName={() => {
            setNameDraft(userName);
            setEditingName(true);
          }}
          onSignIn={() => void handleSignIn()}
          onSignOut={() => void handleSignOut()}
          onToggleDarkMode={() => setDarkMode((d) => !d)}
        />

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Compact Mobile Top Bar for non-chat sections (chat integrates menu into its single header) */}
          {activeTab !== 'chat' && (
            <header className="flex md:hidden h-13 shrink-0 items-center justify-between border-b border-slate-200/80 bg-white/95 px-2.5 backdrop-blur-md pt-safe dark:border-slate-800 dark:bg-[#0B0F17]/95">
              <div className="flex min-w-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(true)}
                  aria-label="Open navigation drawer"
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-slate-600 hover:bg-slate-100 cursor-pointer dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <Menu className="h-5 w-5" />
                </button>
                <div className="flex min-w-0 items-center gap-2">
                  <CortexLogoMark size={20} />
                  <span className="truncate font-display text-sm font-semibold text-slate-900 dark:text-white">
                    {mobileTabLabels[activeTab]}
                  </span>
                </div>
              </div>

              <button
                type="button"
                onClick={() => void handleNewChat()}
                className="inline-flex min-h-[40px] shrink-0 items-center gap-1 rounded-xl bg-[#111827] px-3 py-1.5 text-xs font-medium text-white cursor-pointer dark:bg-[#7C68EE]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>New chat</span>
              </button>
            </header>
          )}

          {firestoreQuotaExceeded && backendStorageMode !== 'device_primary' && !quotaBannerDismissed && (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50/90 px-4 py-2 text-xs text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200"
            >
              <div className="min-w-0 flex-1">
                <span className="font-semibold">Firestore daily free write quota reached.</span>{' '}
                <span>
                  Cloud auto-sync is paused until midnight Pacific so retries don&apos;t overload the backend (local storage remains active).{' '}
                </span>
                <a
                  href={FIRESTORE_UPGRADE_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="font-medium underline underline-offset-2 hover:opacity-80"
                >
                  Open Firestore Console
                </a>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    clearFirestoreQuotaExhausted();
                    if (authUser) void syncAccountData(authUser);
                  }}
                  className="rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-[11px] font-medium text-amber-900 hover:bg-amber-100 cursor-pointer dark:border-amber-800 dark:bg-amber-900/40 dark:text-amber-100"
                >
                  Retry sync
                </button>
                <button
                  type="button"
                  onClick={() => setQuotaBannerDismissed(true)}
                  className="rounded-lg px-2 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-100 cursor-pointer dark:text-amber-200 dark:hover:bg-amber-900/40"
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {activeTab === 'chat' && (
            <ChatWorkspace
              session={activeSession}
              presets={presets}
              globalMemory={globalMemory}
              savedPrompts={savedPrompts}
              userName={authUser?.displayName || userName}
              isRunning={isRunning}
              streamingContent={streamingContent}
              liveToolCalls={liveToolCalls}
              pendingApproval={pendingApproval}
              errorMessage={errorMessage}
              connectedMcpCount={connectedMcpCount}
              onOpenMobileMenu={() => setMobileMenuOpen(true)}
              onUpdatePreset={handleUpdatePreset}
              onUpdatePermission={handleUpdatePermission}
              onToggleTool={handleToggleTool}
              onSendPrompt={handleSendPrompt}
              onCancelRun={handleCancelRun}
              onApproveTool={handleApproveTool}
              onSaveFile={handleSaveFile}
              onSavePrompt={handleSavePrompt}
              onNavigateTab={setActiveTab}
              onClearChat={handleClearChat}
            />
          )}

          {activeTab === 'explore' && (
            <ExploreView
              session={activeSession}
              presets={presets}
              onSelectPreset={handleUpdatePreset}
              onMountCustomPlugin={handleMountCustomPlugin}
              onToggleCustomPlugin={handleToggleCustomPlugin}
              onRemoveCustomPlugin={handleRemoveCustomPlugin}
              onToggleTool={handleToggleTool}
            />
          )}

          {activeTab === 'terminal' && (
            <TerminalView
              session={activeSession}
              entries={terminalLogs[activeSession.id] ?? []}
              onExecuteCommand={handleExecuteTerminalCommand}
              onClearTerminal={() =>
                setTerminalLogs((prev) => ({ ...prev, [activeSession.id]: [] }))
              }
            />
          )}

          {activeTab === 'mcp' && (
            <McpHubView
              session={activeSession}
              authUser={authUser}
              authLoading={authLoading}
              mcpServers={mcpServers}
              accountApps={accountApps}
              mcpActivities={mcpActivities}
              mcpTokens={mcpTokens}
              newlyMintedToken={newlyMintedToken}
              onSignIn={handleSignIn}
              onSignOut={handleSignOut}
              onToggleServer={handleToggleMcpServer}
              onInvokeServerTool={handleInvokeMcpServerTool}
              onCreateToken={handleCreateMcpToken}
              onRevokeToken={handleRevokeMcpToken}
              onSaveWorkspaceAsApp={handleSaveWorkspaceAsApp}
              onOpenAppInWorkspace={handleOpenAppInWorkspace}
              onDeleteApp={handleDeleteApp}
              onSyncAccountApps={handleSyncAccountApps}
              onRefreshMcpServers={() => refreshMcpServers(activeSession.id)}
              onOpenChat={() => setActiveTab('chat')}
            />
          )}

          {activeTab === 'library' && (
            <LibraryView
              session={activeSession}
              globalMemory={globalMemory}
              savedPrompts={savedPrompts}
              onSaveMemory={handleSaveMemory}
              onDeleteMemory={handleDeleteMemory}
              onSavePrompt={handleSavePrompt}
              onDeletePrompt={handleDeletePrompt}
              onUsePrompt={(content) => {
                setActiveTab('chat');
                void handleSendPrompt(content);
              }}
            />
          )}

          {activeTab === 'files' && (
            <FilesView
              session={activeSession}
              onSaveFile={handleSaveFile}
              onDeleteFile={handleDeleteFile}
              onCreateCheckpoint={handleCreateCheckpoint}
              onRestoreCheckpoint={handleRestoreCheckpoint}
            />
          )}

          {activeTab === 'history' && (
            <HistoryView
              session={activeSession}
              mcpActivities={mcpActivities}
              onRefreshMcpActivities={() => refreshMcpActivities()}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsView
              authUser={authUser}
              authReady={authReady}
              authLoading={authLoading}
              darkMode={darkMode}
              userName={userName}
              presets={presets}
              userSettings={userSettings}
              backendStorageMode={backendStorageMode}
              accountAppsCount={accountApps.length}
              onUpdateUserSettings={handleUpdateUserSettings}
              onUpdateUserName={(cleanName) => {
                setUserName(cleanName);
                try {
                  localStorage.setItem(USER_NAME_KEY, cleanName);
                } catch {
                  // Ignore
                }
                if (cleanName) {
                  void handleSaveMemory('user.name', cleanName, 'global');
                }
              }}
              onToggleDarkMode={() => setDarkMode((d) => !d)}
              onSyncAccountApps={handleSyncAccountApps}
              onSignIn={handleSignIn}
              onSignOut={handleSignOut}
            />
          )}

          {/* Mobile Thumb-Zone Bottom Tab Bar (hidden during active keyboard input & on desktop) */}
          {!mobileKeyboardActive && (
            <nav
              aria-label="Mobile quick navigation"
              className="grid md:hidden shrink-0 grid-cols-5 items-center border-t border-slate-200/80 bg-white/95 pt-1 pb-safe backdrop-blur-md dark:border-slate-800 dark:bg-[#0B0F17]/95"
            >
              {(
                [
                  { id: 'mcp', label: 'MCP Hub', icon: Server },
                  { id: 'chat', label: 'Chat', icon: MessageSquare },
                  { id: 'terminal', label: 'Terminal', icon: Terminal },
                  { id: 'files', label: 'Files', icon: FolderOpen },
                ] as const
              ).map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setActiveTab(item.id)}
                    className={`flex min-h-[48px] flex-col items-center justify-center gap-0.5 text-[10px] font-medium tracking-tight transition-colors cursor-pointer ${
                      active
                        ? 'text-[#6D5DF6] dark:text-[#A78BFA]'
                        : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    <Icon className="h-[19px] w-[19px]" />
                    <span>{item.label}</span>
                  </button>
                );
              })}

              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                className={`flex min-h-[48px] flex-col items-center justify-center gap-0.5 text-[10px] font-medium tracking-tight transition-colors cursor-pointer ${
                  activeTab === 'explore' ||
                  activeTab === 'library' ||
                  activeTab === 'history' ||
                  activeTab === 'settings'
                    ? 'text-[#6D5DF6] dark:text-[#A78BFA]'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                <Menu className="h-[19px] w-[19px]" />
                <span>More</span>
              </button>
            </nav>
          )}
        </div>
      </div>

      {/* Inline display name modal */}
      {editingName && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 p-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const clean = nameDraft.trim();
              setUserName(clean);
              try {
                localStorage.setItem(USER_NAME_KEY, clean);
              } catch {
                // Ignore
              }
              if (clean) {
                void handleSaveMemory('user.name', clean, 'global');
              }
              setEditingName(false);
            }}
            className="w-full max-w-sm space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xl dark:border-slate-800 dark:bg-[#111827]"
          >
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                Workspace Profile
              </h2>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Set a display name. When set, it is also saved into Global AI Memory so Cortex remembers you.
              </p>
            </div>
            <input
              type="text"
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              placeholder="Your name (leave empty for generic greeting)"
              className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-base sm:text-sm text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingName(false)}
                className="min-h-[44px] sm:min-h-0 rounded-xl sm:rounded-lg border border-slate-200 px-4 sm:px-3 py-2 sm:py-1.5 text-xs font-medium text-slate-700 cursor-pointer dark:border-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="min-h-[44px] sm:min-h-0 rounded-xl sm:rounded-lg bg-[#111827] px-4 sm:px-3.5 py-2 sm:py-1.5 text-xs font-medium text-white cursor-pointer dark:bg-[#7C68EE]"
              >
                Save
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
