import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Activity,
  ArrowLeft,
  Check,
  Database,
  Download,
  FolderOpen,
  HardDrive,
  Laptop,
  Lock,
  LogIn,
  LogOut,
  Moon,
  PauseCircle,
  PlayCircle,
  Radio,
  RefreshCw,
  Search,
  ShieldAlert,
  Smartphone,
  Sun,
  Trash2,
  Upload,
  Users,
  X,
  Zap,
} from 'lucide-react';
import type {
  AdminStorageConfig,
  AdminStorageMode,
  AdminUserBundle,
  DeviceBackendIoEvent,
  DeviceLiveStatus,
  DeviceRelayCommand,
} from '../../shared/types.ts';
import {
  applyMutationToDeviceDb,
  deleteUserBundleFromDeviceDb,
  deleteUserFromDeviceFolder,
  formatBytesCompact,
  inspectAndPersistDeviceStorage,
  loadAllUserBundlesFromDeviceDb,
  loadMetaFromDeviceDb,
  loadUserBundleFromDeviceDb,
  pickDeviceStorageFolder,
  readBundlesFromDeviceFolder,
  saveMetaToDeviceDb,
  saveUserBundlesToDeviceDb,
  writeBundlesToDeviceFolder,
  writeSingleUserToDeviceFolder,
  type DeviceDirectoryHandleLike,
  type DeviceStorageMetrics,
} from '../lib/adminDeviceDb.ts';

const ADMIN_OWNER_EMAIL = 'tm702384@gmail.com';

interface AdminStorageConsoleProps {
  authUser: User | null;
  authReady: boolean;
  authLoading: boolean;
  darkMode: boolean;
  embedded?: boolean;
  onSignIn: () => Promise<void>;
  onSignOut: () => Promise<void>;
  onToggleDarkMode: () => void;
}

const DEFAULT_CONFIG: AdminStorageConfig = {
  storageMode: 'device_primary',
  autoSyncIntervalSec: 30,
  allowNewUsers: true,
  defaultUserMaxApps: 50,
  deviceNodeLabel: 'Admin Phone / Computer',
};

interface WakeLockSentinelLike {
  release: () => Promise<void>;
  released?: boolean;
}

export const AdminStorageConsole: React.FC<AdminStorageConsoleProps> = ({
  authUser,
  authReady,
  authLoading,
  darkMode,
  embedded = false,
  onSignIn,
  onSignOut,
  onToggleDarkMode,
}) => {
  const isAuthorized = Boolean(
    authUser &&
      authUser.email &&
      authUser.email.trim().toLowerCase() === ADMIN_OWNER_EMAIL &&
      authUser.emailVerified,
  );

  const [config, setConfig] = useState<AdminStorageConfig>(DEFAULT_CONFIG);
  const [bundles, setBundles] = useState<AdminUserBundle[]>([]);
  const [deviceMetrics, setDeviceMetrics] = useState<DeviceStorageMetrics | null>(null);
  const [linkedFolder, setLinkedFolder] = useState<DeviceDirectoryHandleLike | null>(null);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [busyUid, setBusyUid] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const [relayState, setRelayState] = useState<'connecting' | 'online' | 'reconnecting'>('connecting');
  const [liveStatus, setLiveStatus] = useState<DeviceLiveStatus | null>(null);
  const [ioLogs, setIoLogs] = useState<DeviceBackendIoEvent[]>([]);
  const [wakeLockActive, setWakeLockActive] = useState(false);
  const [wakeLockSupported] = useState(() =>
    typeof navigator !== 'undefined' && 'wakeLock' in navigator,
  );

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'suspended'>('all');
  const [selectedUid, setSelectedUid] = useState<string | null>(null);
  const [notesDraft, setNotesDraft] = useState('');
  const [maxAppsDraft, setMaxAppsDraft] = useState('');
  const [externalBridgeUrl, setExternalBridgeUrl] = useState(
    'https://ais-pre-mj4hbym75bnuowrspbjfl3-24420755510.asia-southeast1.run.app',
  );
  const [syncingExternal, setSyncingExternal] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const linkedFolderRef = useRef<DeviceDirectoryHandleLike | null>(linkedFolder);
  const configRef = useRef<AdminStorageConfig>(config);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);

  useEffect(() => {
    linkedFolderRef.current = linkedFolder;
  }, [linkedFolder]);

  useEffect(() => {
    configRef.current = config;
  }, [config]);

  const appendIoLog = useCallback((entry: Omit<DeviceBackendIoEvent, 'id' | 'timestamp'>) => {
    setIoLogs((prev) => [
      {
        id: `io_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: Date.now(),
        ...entry,
      },
      ...prev.slice(0, 29),
    ]);
  }, []);

  const navigateHome = () => {
    window.history.pushState({}, '', '/');
    window.location.href = '/';
  };

  const toggleWakeLock = async () => {
    const nav = navigator as unknown as {
      wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
    };
    if (!nav.wakeLock) return;
    if (wakeLockActive && wakeLockRef.current) {
      await wakeLockRef.current.release().catch(() => {});
      wakeLockRef.current = null;
      setWakeLockActive(false);
      setNotice('Screen wake lock released.');
      return;
    }
    try {
      const sentinel = await nav.wakeLock.request('screen');
      wakeLockRef.current = sentinel;
      setWakeLockActive(true);
      setNotice('Screen will stay awake while this device serves as backend storage.');
    } catch {
      setErrorText('Could not activate screen wake lock on this browser.');
    }
  };

  useEffect(() => {
    return () => {
      if (wakeLockRef.current) {
        void wakeLockRef.current.release().catch(() => {});
      }
    };
  }, []);

  const pullAndStoreOnDevice = useCallback(async () => {
    if (!authUser || !isAuthorized) return;
    setSyncing(true);
    setErrorText(null);
    try {
      const token = await authUser.getIdToken();
      const res = await fetch('/api/admin/storage/pull', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = (await res.json().catch(() => ({}))) as {
        config?: AdminStorageConfig;
        users?: AdminUserBundle[];
        liveStatus?: DeviceLiveStatus;
        error?: string;
      };
      if (!res.ok) {
        setErrorText(data.error || 'Failed to pull database records.');
        return;
      }
      if (data.liveStatus) setLiveStatus(data.liveStatus);

      const nextCfg: AdminStorageConfig = {
        ...(data.config || DEFAULT_CONFIG),
        lastDeviceSyncAt: Date.now(),
      };
      const serverUsers = Array.isArray(data.users) ? data.users : [];

      const existingLocal = await loadAllUserBundlesFromDeviceDb();
      const mergedMap = new Map<string, AdminUserBundle>();
      for (const b of existingLocal) {
        if (b?.user?.uid) mergedMap.set(b.user.uid, b);
      }
      for (const b of serverUsers) {
        if (!b?.user?.uid) continue;
        const prev = mergedMap.get(b.user.uid);
        const prevSessions = prev?.sessions?.length ?? 0;
        const nextSessions = b.sessions?.length ?? 0;
        if (
          !prev ||
          b.apps.length >= prev.apps.length ||
          nextSessions > prevSessions ||
          b.user.lastSeenAt >= prev.user.lastSeenAt
        ) {
          mergedMap.set(b.user.uid, {
            ...b,
            sessions: b.sessions && b.sessions.length > 0 ? b.sessions : prev?.sessions ?? [],
          });
        }
      }
      const mergedList = [...mergedMap.values()].sort(
        (a, b) => (b.user.lastSeenAt ?? 0) - (a.user.lastSeenAt ?? 0),
      );

      await saveUserBundlesToDeviceDb(mergedList);
      await saveMetaToDeviceDb('config', nextCfg);
      if (linkedFolderRef.current) {
        await writeBundlesToDeviceFolder(linkedFolderRef.current, nextCfg, mergedList);
      }

      setConfig(nextCfg);
      setBundles(mergedList);
      const metrics = await inspectAndPersistDeviceStorage();
      setDeviceMetrics(metrics);
      appendIoLog({
        op: 'sync',
        target: `${mergedList.length} user(s)`,
        detail: 'Reconciled server & device IndexedDB',
        status: 'ok',
      });
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Unable to sync with device storage.');
    } finally {
      setSyncing(false);
      setLoading(false);
    }
  }, [appendIoLog, authUser, isAuthorized]);

  // Live SSE Device Storage Relay — turns this open page into Cortex's live backend storage engine
  useEffect(() => {
    if (!authUser || !isAuthorized) return;
    let cancelled = false;
    let abortCtrl: AbortController | null = null;
    let reconnectTimer: number | null = null;

    const sendDeviceReply = async (
      reqId: string,
      payload: { ok: boolean; result?: unknown; error?: string },
    ) => {
      try {
        const token = await authUser.getIdToken();
        await fetch('/api/admin/storage/device-reply', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ reqId, ...payload }),
        });
      } catch {
        // Ignore transient reply errors
      }
    };

    const handleRelayCommand = async (cmd: DeviceRelayCommand) => {
      if (cancelled) return;
      if (cmd.type === 'hello') {
        setRelayState('online');
        setConfig((prev) => ({ ...prev, ...cmd.config }));
        await saveMetaToDeviceDb('config', cmd.config);

        if (cmd.pendingMutations.length > 0) {
          const ackIds: string[] = [];
          for (const mut of cmd.pendingMutations) {
            const { bundle, summary } = await applyMutationToDeviceDb(mut);
            ackIds.push(mut.id);
            if (linkedFolderRef.current) {
              if (bundle) {
                await writeSingleUserToDeviceFolder(linkedFolderRef.current, bundle).catch(() => {});
              } else if (mut.type === 'delete_user') {
                await deleteUserFromDeviceFolder(linkedFolderRef.current, mut.uid).catch(() => {});
              }
            }
            appendIoLog({
              op: mut.type === 'delete_app' || mut.type === 'delete_user' ? 'delete' : 'write',
              target: mut.uid.slice(0, 12),
              detail: `Flushed queued: ${summary}`,
              status: 'ok',
            });
          }
          const token = await authUser.getIdToken();
          await fetch('/api/admin/storage/ack-mutations', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ ids: ackIds }),
          }).catch(() => {});
        }

        const localBundles = await loadAllUserBundlesFromDeviceDb();
        setBundles(localBundles);

        if (cmd.hydrateRequested && localBundles.length > 0) {
          const token = await authUser.getIdToken();
          await fetch('/api/admin/storage/push-all', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ bundles: localBundles }),
          }).catch(() => {});
          appendIoLog({
            op: 'sync',
            target: `${localBundles.length} user(s)`,
            detail: 'Auto-hydrated server from this device',
            status: 'ok',
          });
        }

        await pullAndStoreOnDevice();
        return;
      }

      if (cmd.type === 'write_mutation') {
        try {
          const { bundle, summary } = await applyMutationToDeviceDb(cmd.mutation);
          if (linkedFolderRef.current) {
            if (bundle) {
              await writeSingleUserToDeviceFolder(linkedFolderRef.current, bundle).catch(() => {});
            } else if (cmd.mutation.type === 'delete_user') {
              await deleteUserFromDeviceFolder(linkedFolderRef.current, cmd.mutation.uid).catch(() => {});
            }
          }
          const refreshed = await loadAllUserBundlesFromDeviceDb();
          setBundles(refreshed);
          setConfig((c) => ({ ...c, lastDeviceSyncAt: Date.now() }));
          setLiveStatus((prev) =>
            prev ? { ...prev, writesSaved: prev.writesSaved + 1 } : prev,
          );
          appendIoLog({
            op: cmd.mutation.type.startsWith('delete') ? 'delete' : 'write',
            target: bundle?.user.email || cmd.mutation.uid.slice(0, 14),
            detail: summary,
            status: 'ok',
          });
          void sendDeviceReply(cmd.reqId, { ok: true, result: { saved: true } });
        } catch (err) {
          void sendDeviceReply(cmd.reqId, {
            ok: false,
            error: err instanceof Error ? err.message : 'Write failed on device',
          });
        }
        return;
      }

      if (cmd.type === 'read_user_bundle') {
        try {
          let bundle = await loadUserBundleFromDeviceDb(cmd.uid);
          if (!bundle && linkedFolderRef.current) {
            const folderAll = await readBundlesFromDeviceFolder(linkedFolderRef.current);
            bundle = folderAll.find((b) => b.user.uid === cmd.uid) ?? null;
          }
          setLiveStatus((prev) =>
            prev ? { ...prev, readsServed: prev.readsServed + 1 } : prev,
          );
          appendIoLog({
            op: 'read',
            target: bundle?.user.email || cmd.uid.slice(0, 14),
            detail: bundle
              ? `Served ${bundle.apps.length} app(s) from device`
              : 'User not in device vault yet',
            status: 'ok',
          });
          void sendDeviceReply(cmd.reqId, { ok: true, result: bundle });
        } catch (err) {
          void sendDeviceReply(cmd.reqId, {
            ok: false,
            error: err instanceof Error ? err.message : 'Read failed on device',
          });
        }
        return;
      }

      if (cmd.type === 'read_all_bundles') {
        const all = await loadAllUserBundlesFromDeviceDb();
        void sendDeviceReply(cmd.reqId, { ok: true, result: all });
      }
    };

    const connectStream = async () => {
      if (cancelled) return;
      abortCtrl = new AbortController();
      setRelayState((s) => (s === 'online' ? 'reconnecting' : 'connecting'));

      try {
        const token = await authUser.getIdToken();
        const res = await fetch('/api/admin/storage/device-stream', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            deviceLabel: configRef.current.deviceNodeLabel,
          }),
          signal: abortCtrl.signal,
        });

        if (!res.ok || !res.body) {
          throw new Error(`Device relay failed (${res.status})`);
        }

        setRelayState('online');
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!cancelled) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
            if (!dataLine) continue;
            try {
              const cmd = JSON.parse(dataLine.slice(6)) as DeviceRelayCommand;
              void handleRelayCommand(cmd);
            } catch {
              // Ignore malformed event
            }
          }
        }
      } catch {
        // Retry below
      }

      if (!cancelled) {
        setRelayState('reconnecting');
        reconnectTimer = window.setTimeout(() => {
          void connectStream();
        }, 2500);
      }
    };

    setLoading(true);
    void (async () => {
      const [metrics, localCfg, localBundles] = await Promise.all([
        inspectAndPersistDeviceStorage(),
        loadMetaFromDeviceDb<AdminStorageConfig>('config'),
        loadAllUserBundlesFromDeviceDb(),
      ]);
      if (cancelled) return;
      setDeviceMetrics(metrics);
      if (localCfg) setConfig(localCfg);
      if (localBundles.length > 0) setBundles(localBundles);
      setLoading(false);
      void connectStream();
    })();

    return () => {
      cancelled = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      abortCtrl?.abort();
    };
  }, [appendIoLog, authUser, isAuthorized, pullAndStoreOnDevice]);

  useEffect(() => {
    if (!isAuthorized || !config.autoSyncIntervalSec || config.autoSyncIntervalSec <= 0) return;
    const ms = Math.max(15, config.autoSyncIntervalSec) * 1000;
    const timer = window.setInterval(() => {
      void pullAndStoreOnDevice();
    }, ms);
    return () => window.clearInterval(timer);
  }, [isAuthorized, config.autoSyncIntervalSec, pullAndStoreOnDevice]);

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authUser || !isAuthorized) return;
    setSavingConfig(true);
    setErrorText(null);
    setNotice(null);
    try {
      const token = await authUser.getIdToken();
      const res = await fetch('/api/admin/storage/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(config),
      });
      const data = (await res.json().catch(() => ({}))) as {
        config?: AdminStorageConfig;
        error?: string;
      };
      if (!res.ok) {
        setErrorText(data.error || 'Could not save storage settings.');
        return;
      }
      if (data.config) {
        setConfig(data.config);
        await saveMetaToDeviceDb('config', data.config);
      }
      setNotice('Database configuration saved and active.');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleLinkDeviceFolder = async () => {
    setErrorText(null);
    try {
      const handle = await pickDeviceStorageFolder();
      setLinkedFolder(handle);
      const written = await writeBundlesToDeviceFolder(handle, config, bundles);
      setNotice(`Linked folder "${handle.name}" — live writes now save to disk automatically (${written} user files).`);
    } catch (err) {
      if ((err as { name?: string })?.name !== 'AbortError') {
        setErrorText(err instanceof Error ? err.message : 'Folder access cancelled or unavailable.');
      }
    }
  };

  const handleReadFromDeviceFolder = async () => {
    if (!linkedFolder) return;
    setSyncing(true);
    setErrorText(null);
    try {
      const folderBundles = await readBundlesFromDeviceFolder(linkedFolder);
      if (folderBundles.length > 0) {
        await saveUserBundlesToDeviceDb(folderBundles);
        setBundles(folderBundles);
        setNotice(`Loaded ${folderBundles.length} user record(s) from folder "${linkedFolder.name}".`);
      } else {
        setNotice(`No user files found inside "${linkedFolder.name}/users" yet.`);
      }
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Failed reading linked device folder.');
    } finally {
      setSyncing(false);
    }
  };

  const handleServeAllDeviceToLive = async () => {
    if (!authUser || !isAuthorized || bundles.length === 0) return;
    setSyncing(true);
    setErrorText(null);
    try {
      const token = await authUser.getIdToken();
      const res = await fetch('/api/admin/storage/push-all', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ bundles }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        restoredUsers?: number;
        totalApps?: number;
        error?: string;
      };
      if (!res.ok) {
        setErrorText(data.error || 'Could not serve device database to server.');
        return;
      }
      setNotice(
        `Served ${data.restoredUsers ?? 0} user database(s) (${data.totalApps ?? 0} app(s)) from this device to Cortex.`,
      );
    } finally {
      setSyncing(false);
    }
  };

  const handlePushSingleUser = async (bundle: AdminUserBundle) => {
    if (!authUser || !isAuthorized) return;
    setBusyUid(bundle.user.uid);
    setErrorText(null);
    try {
      const token = await authUser.getIdToken();
      const res = await fetch('/api/admin/storage/push-user', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ bundle }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        appsRestored?: number;
        error?: string;
      };
      if (!res.ok) {
        setErrorText(data.error || 'Failed to push user database.');
        return;
      }
      setNotice(`Served ${bundle.user.email} (${data.appsRestored ?? 0} app(s)) from this device.`);
    } finally {
      setBusyUid(null);
    }
  };

  const handleToggleSuspendUser = async (bundle: AdminUserBundle) => {
    if (!authUser || !isAuthorized) return;
    setBusyUid(bundle.user.uid);
    setErrorText(null);
    try {
      const token = await authUser.getIdToken();
      const nextSuspended = !bundle.user.suspended;
      const res = await fetch(`/api/admin/storage/users/${encodeURIComponent(bundle.user.uid)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ suspended: nextSuspended }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setErrorText(data.error || 'Failed updating user status.');
        return;
      }
      const updated = bundles.map((b) =>
        b.user.uid === bundle.user.uid
          ? { ...b, user: { ...b.user, suspended: nextSuspended } }
          : b,
      );
      setBundles(updated);
      await saveUserBundlesToDeviceDb(updated);
    } finally {
      setBusyUid(null);
    }
  };

  const handleSaveUserPolicy = async () => {
    if (!authUser || !isAuthorized || !selectedUid) return;
    setBusyUid(selectedUid);
    setErrorText(null);
    try {
      const token = await authUser.getIdToken();
      const parsedMax = maxAppsDraft.trim() ? Number(maxAppsDraft.trim()) : null;
      const res = await fetch(`/api/admin/storage/users/${encodeURIComponent(selectedUid)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          notes: notesDraft,
          maxAppsOverride: parsedMax && Number.isFinite(parsedMax) ? parsedMax : null,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setErrorText(data.error || 'Could not update user policy.');
        return;
      }
      const updated = bundles.map((b) =>
        b.user.uid === selectedUid
          ? {
              ...b,
              user: {
                ...b.user,
                notes: notesDraft,
                ...(parsedMax && Number.isFinite(parsedMax) ? { maxAppsOverride: parsedMax } : {}),
              },
            }
          : b,
      );
      setBundles(updated);
      await saveUserBundlesToDeviceDb(updated);
      setNotice('Saved user database policy.');
    } finally {
      setBusyUid(null);
    }
  };

  const handleDeleteUser = async (bundle: AdminUserBundle) => {
    if (!authUser || !isAuthorized) return;
    setBusyUid(bundle.user.uid);
    setErrorText(null);
    try {
      const token = await authUser.getIdToken();
      const res = await fetch(`/api/admin/storage/users/${encodeURIComponent(bundle.user.uid)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setErrorText(data.error || 'Unable to delete user data.');
        return;
      }
      await deleteUserBundleFromDeviceDb(bundle.user.uid);
      if (linkedFolderRef.current) {
        await deleteUserFromDeviceFolder(linkedFolderRef.current, bundle.user.uid).catch(() => {});
      }
      setBundles((prev) => prev.filter((b) => b.user.uid !== bundle.user.uid));
      if (selectedUid === bundle.user.uid) setSelectedUid(null);
      setNotice(`Removed user data for ${bundle.user.email} from device & live server.`);
    } finally {
      setBusyUid(null);
    }
  };

  const handleExportArchiveFile = () => {
    const payload = {
      format: 'cortex-device-database-v1',
      exportedAt: Date.now(),
      config,
      users: bundles,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cortex-device-db-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setNotice(`Downloaded database backup (${bundles.length} user(s)) to your device storage.`);
  };

  const handleImportArchiveFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setErrorText(null);
    try {
      const raw = JSON.parse(await file.text()) as {
        config?: AdminStorageConfig;
        users?: AdminUserBundle[];
      };
      const importedUsers = Array.isArray(raw.users) ? raw.users.filter((u) => u?.user?.uid) : [];
      if (importedUsers.length === 0) {
        setErrorText('Selected backup file does not contain any valid user records.');
        return;
      }
      await saveUserBundlesToDeviceDb(importedUsers);
      if (raw.config) {
        await saveMetaToDeviceDb('config', raw.config);
        setConfig(raw.config);
      }
      setBundles(importedUsers);
      const token = await authUser?.getIdToken();
      if (token) {
        await fetch('/api/admin/storage/push-all', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ bundles: importedUsers }),
        }).catch(() => {});
      }
      setNotice(`Imported & pushed ${importedUsers.length} user record(s) with all projects to live backend!`);
    } catch {
      setErrorText('Could not parse backup JSON file.');
    }
  };

  const handleSyncFromExternalUrl = async () => {
    if (!externalBridgeUrl.trim()) return;
    setSyncingExternal(true);
    setErrorText(null);
    try {
      const cleanUrl = externalBridgeUrl.trim().replace(/\/+$/, '');
      const token = await authUser?.getIdToken();
      const res = await fetch(`${cleanUrl}/api/admin/storage/remote-bridge/export-all`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const data = (await res.json().catch(() => ({}))) as {
        users?: AdminUserBundle[];
        config?: AdminStorageConfig;
        error?: string;
      };
      if (!res.ok) {
        setErrorText(
          data.error ||
            'Failed to pull from remote URL. Ensure you are signed in as tm702384@gmail.com on both sites.',
        );
        return;
      }
      const incomingUsers = Array.isArray(data.users) ? data.users.filter((u) => u?.user?.uid) : [];
      if (incomingUsers.length === 0) {
        setErrorText('No user projects found on the remote URL.');
        return;
      }
      await saveUserBundlesToDeviceDb(incomingUsers);
      setBundles(incomingUsers);
      if (token) {
        await fetch('/api/admin/storage/push-all', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ bundles: incomingUsers }),
        }).catch(() => {});
      }
      setNotice(`Successfully imported ${incomingUsers.length} user record(s) and all projects from AI Studio!`);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Error syncing from remote URL');
    } finally {
      setSyncingExternal(false);
    }
  };

  const filteredBundles = useMemo(() => {
    const q = search.trim().toLowerCase();
    return bundles.filter((b) => {
      if (statusFilter === 'active' && b.user.suspended) return false;
      if (statusFilter === 'suspended' && !b.user.suspended) return false;
      if (!q) return true;
      return (
        b.user.email.toLowerCase().includes(q) ||
        b.user.displayName.toLowerCase().includes(q) ||
        b.user.uid.toLowerCase().includes(q)
      );
    });
  }, [bundles, search, statusFilter]);

  const totalAppsStored = useMemo(
    () => bundles.reduce((acc, b) => acc + (b.apps?.length ?? 0), 0),
    [bundles],
  );

  const selectedBundle = useMemo(
    () => bundles.find((b) => b.user.uid === selectedUid) || null,
    [bundles, selectedUid],
  );

  if (!authReady) {
    return (
      <div
        className={
          embedded
            ? 'flex items-center justify-center rounded-2xl border border-slate-200 bg-white p-10 text-sm text-slate-500 dark:border-slate-800 dark:bg-[#111827] dark:text-slate-400'
            : 'flex min-h-dvh items-center justify-center bg-[#F5F5F7] text-sm text-slate-500 dark:bg-[#0B0F17] dark:text-slate-400'
        }
      >
        Verifying admin session...
      </div>
    );
  }

  if (!authUser) {
    return (
      <div
        className={
          embedded
            ? 'flex items-center justify-center py-6'
            : 'flex min-h-dvh items-center justify-center bg-[#F5F5F7] p-4 dark:bg-[#0B0F17]'
        }
      >
        <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 text-center dark:border-slate-800 dark:bg-[#111827]">
          <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl border border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200">
            <Lock className="h-5 w-5" />
          </div>
          <h1 className="mt-4 font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
            Restricted Storage Console (657)
          </h1>
          <p className="mt-1.5 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
            Sign in with the authorized administrator Google account to connect this device as Cortex&apos;s backend storage.
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              disabled={authLoading}
              onClick={() => void onSignIn()}
              className="inline-flex items-center gap-2 rounded-xl bg-[#111827] px-4 py-2.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap cursor-pointer dark:bg-[#7C68EE]"
            >
              <LogIn className="h-3.5 w-3.5" />
              <span>{authLoading ? 'Signing in...' : 'Sign in with Google'}</span>
            </button>
            {!embedded && (
              <button
                type="button"
                onClick={navigateHome}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 px-3.5 py-2.5 text-xs font-medium text-slate-600 hover:bg-slate-50 whitespace-nowrap cursor-pointer dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>Back</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (!isAuthorized) {
    return (
      <div
        className={
          embedded
            ? 'flex items-center justify-center py-6'
            : 'flex min-h-dvh items-center justify-center bg-[#F5F5F7] p-4 dark:bg-[#0B0F17]'
        }
      >
        <div className="w-full max-w-md rounded-2xl border border-rose-200 bg-white p-6 text-center dark:border-rose-900/50 dark:bg-[#111827]">
          <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl border border-rose-200 bg-rose-50 text-rose-600 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-400">
            <ShieldAlert className="h-5 w-5" />
          </div>
          <h1 className="mt-4 font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
            403 · Access Denied
          </h1>
          <p className="mt-1.5 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
            Signed in as <span className="font-mono text-slate-700 dark:text-slate-200">{authUser.email}</span>.
            The 657 storage administration console is strictly restricted to the configured administrator account.
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={() => void onSignOut()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#111827] px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap cursor-pointer dark:bg-slate-800"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>Switch Account</span>
            </button>
            {!embedded && (
              <button
                type="button"
                onClick={navigateHome}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 whitespace-nowrap cursor-pointer dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>Return to Cortex</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className={
        embedded
          ? 'space-y-5 text-slate-900 dark:text-slate-100'
          : 'min-h-dvh bg-[#F5F5F7] text-slate-900 dark:bg-[#0B0F17] dark:text-slate-100'
      }
    >
      {/* Top Bar */}
      {embedded ? (
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#111827]">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-slate-50 text-[#6D5DF6] dark:border-slate-700 dark:bg-slate-900 dark:text-[#A78BFA]">
              <HardDrive className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  657 · Live Device Storage Backend
                </span>
                <span
                  className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] font-medium ${
                    relayState === 'online'
                      ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                      : 'bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300'
                  }`}
                >
                  <Radio className={`h-3 w-3 ${relayState === 'online' ? 'animate-pulse' : ''}`} />
                  <span>
                    {relayState === 'online'
                      ? 'ONLINE · Serving Live Requests'
                      : relayState === 'reconnecting'
                        ? 'Reconnecting Relay...'
                        : 'Connecting Relay...'}
                  </span>
                </span>
              </div>
              <div className="truncate font-mono text-[11px] text-slate-500 dark:text-slate-400">
                {authUser.email} · Reads served: {liveStatus?.readsServed ?? 0} · Writes saved: {liveStatus?.writesSaved ?? 0}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {wakeLockSupported && (
              <button
                type="button"
                onClick={() => void toggleWakeLock()}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
                  wakeLockActive
                    ? 'border-emerald-500/40 bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
                }`}
              >
                <Zap className="h-3.5 w-3.5" />
                <span>{wakeLockActive ? 'Staying Awake' : 'Keep Awake'}</span>
              </button>
            )}
            <button
              type="button"
              disabled={syncing}
              onClick={() => void pullAndStoreOnDevice()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap disabled:opacity-50 cursor-pointer dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
              <span>{syncing ? 'Syncing...' : 'Pull to Device'}</span>
            </button>
            <button
              type="button"
              disabled={syncing || bundles.length === 0}
              onClick={() => void handleServeAllDeviceToLive()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#111827] px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE] dark:hover:bg-[#6D5DF6]"
            >
              <Upload className="h-3.5 w-3.5" />
              <span>Serve Device to Live</span>
            </button>
          </div>
        </div>
      ) : (
        <header className="border-b border-slate-200 bg-white px-4 py-3.5 sm:px-6 dark:border-slate-800 dark:bg-[#111827]">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-slate-50 text-[#6D5DF6] dark:border-slate-700 dark:bg-slate-900 dark:text-[#A78BFA]">
                <HardDrive className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Cortex / Live Device Storage Backend
                  </span>
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] font-medium ${
                      relayState === 'online'
                        ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                        : 'bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300'
                    }`}
                  >
                    <Radio className={`h-3 w-3 ${relayState === 'online' ? 'animate-pulse' : ''}`} />
                    <span>
                      {relayState === 'online'
                        ? 'ONLINE · Serving Live Requests'
                        : relayState === 'reconnecting'
                          ? 'Reconnecting Relay...'
                          : 'Connecting Relay...'}
                    </span>
                  </span>
                </div>
                <div className="truncate font-mono text-[11px] text-slate-500 dark:text-slate-400">
                  {authUser.email} · /settings/657 · Reads served: {liveStatus?.readsServed ?? 0} · Writes saved: {liveStatus?.writesSaved ?? 0}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {wakeLockSupported && (
                <button
                  type="button"
                  onClick={() => void toggleWakeLock()}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
                    wakeLockActive
                      ? 'border-emerald-500/40 bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
                  }`}
                >
                  <Zap className="h-3.5 w-3.5" />
                  <span>{wakeLockActive ? 'Staying Awake' : 'Keep Awake'}</span>
                </button>
              )}
              <button
                type="button"
                disabled={syncing}
                onClick={() => void pullAndStoreOnDevice()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap disabled:opacity-50 cursor-pointer dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
                <span>{syncing ? 'Syncing...' : 'Pull to Device'}</span>
              </button>
              <button
                type="button"
                disabled={syncing || bundles.length === 0}
                onClick={() => void handleServeAllDeviceToLive()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#111827] px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE] dark:hover:bg-[#6D5DF6]"
              >
                <Upload className="h-3.5 w-3.5" />
                <span>Serve Device to Live</span>
              </button>
              <button
                type="button"
                onClick={onToggleDarkMode}
                className="rounded-lg border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                title="Toggle theme"
              >
                {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
              </button>
              <button
                type="button"
                onClick={navigateHome}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 whitespace-nowrap cursor-pointer dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>Exit</span>
              </button>
            </div>
          </div>
        </header>
      )}

      <main className={embedded ? 'space-y-6' : 'mx-auto max-w-6xl space-y-6 px-4 py-6 sm:px-6'}>
        {notice && (
          <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50/80 px-4 py-2.5 text-xs text-emerald-900 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-200">
            <div className="flex items-center gap-2">
              <Check className="h-3.5 w-3.5 shrink-0" />
              <span>{notice}</span>
            </div>
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="text-emerald-700 hover:opacity-75 cursor-pointer dark:text-emerald-300"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {errorText && (
          <div className="flex items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-800 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
            <span>{errorText}</span>
            <button
              type="button"
              onClick={() => setErrorText(null)}
              className="text-rose-700 hover:opacity-75 cursor-pointer dark:text-rose-300"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Row 1: Device Storage Node + Database Configuration */}
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          {/* Device Storage Node */}
          <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 lg:col-span-6 dark:border-slate-800 dark:bg-[#111827]">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                  Live Device Storage Node
                </h2>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  While this tab is open, every user&apos;s app saves, chat sessions, MCP logs, and custom servers read from and write directly to this device.
                </p>
              </div>
              {deviceMetrics?.deviceType === 'phone' ? (
                <Smartphone className="h-5 w-5 shrink-0 text-[#6D5DF6] dark:text-[#A78BFA]" />
              ) : (
                <Laptop className="h-5 w-5 shrink-0 text-[#6D5DF6] dark:text-[#A78BFA]" />
              )}
            </div>

            <div className="grid grid-cols-3 gap-3 border-y border-slate-100 py-3.5 dark:border-slate-800">
              <div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">Users Stored</div>
                <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                  {bundles.length}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">Apps Stored</div>
                <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                  {totalAppsStored}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">Device Free Quota</div>
                <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                  {deviceMetrics ? formatBytesCompact(deviceMetrics.quotaBytes) : '—'}
                </div>
              </div>
            </div>

            <div className="space-y-1.5 text-xs text-slate-600 dark:text-slate-400">
              <div className="flex items-center justify-between">
                <span>Live Backend Relay</span>
                <span className="font-mono font-medium text-slate-800 dark:text-slate-200">
                  {relayState === 'online' ? 'Connected (Real-Time Reads & Writes)' : 'Connecting...'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span>Persistence Lock</span>
                <span className="font-mono font-medium text-slate-800 dark:text-slate-200">
                  {deviceMetrics?.persisted ? 'Persistent on Device' : 'Browser Managed'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span>Vault Used on Device</span>
                <span className="font-mono tabular-nums text-slate-800 dark:text-slate-200">
                  {deviceMetrics ? formatBytesCompact(deviceMetrics.usageBytes) : '—'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span>Linked Disk Folder</span>
                <span className="font-mono text-slate-800 dark:text-slate-200">
                  {linkedFolder ? `${linkedFolder.name} (Real-Time Mirror)` : 'IndexedDB Vault Active'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span>Last Device Activity</span>
                <span className="font-mono tabular-nums text-slate-800 dark:text-slate-200">
                  {config.lastDeviceSyncAt
                    ? new Date(config.lastDeviceSyncAt).toLocaleTimeString()
                    : 'Waiting for traffic'}
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              {deviceMetrics?.folderSyncSupported && (
                <button
                  type="button"
                  onClick={() => void handleLinkDeviceFolder()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <FolderOpen className="h-3.5 w-3.5 text-[#6D5DF6]" />
                  <span>{linkedFolder ? 'Change Folder' : 'Link Folder on Device'}</span>
                </button>
              )}
              {linkedFolder && (
                <button
                  type="button"
                  onClick={() => void handleReadFromDeviceFolder()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <Database className="h-3.5 w-3.5" />
                  <span>Load From Folder</span>
                </button>
              )}
              <button
                type="button"
                onClick={handleExportArchiveFile}
                disabled={bundles.length === 0}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap disabled:opacity-50 cursor-pointer dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Save File to Phone/PC</span>
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <Upload className="h-3.5 w-3.5" />
                <span>Restore From File</span>
              </button>
              <button
                type="button"
                onClick={async () => {
                  try {
                    const text = JSON.stringify({
                      format: 'cortex-device-database-v1',
                      exportedAt: Date.now(),
                      config,
                      users: bundles,
                    });
                    await navigator.clipboard.writeText(text);
                    setNotice(`Copied all projects and database data (${bundles.length} user(s)) to clipboard!`);
                  } catch {
                    setErrorText('Could not write to clipboard.');
                  }
                }}
                disabled={bundles.length === 0}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap disabled:opacity-50 cursor-pointer dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <span>Copy Data to Clipboard</span>
              </button>
              <button
                type="button"
                onClick={async () => {
                  try {
                    const text = await navigator.clipboard.readText();
                    if (!text) {
                      setErrorText('Clipboard is empty.');
                      return;
                    }
                    const raw = JSON.parse(text) as {
                      config?: AdminStorageConfig;
                      users?: AdminUserBundle[];
                    };
                    const importedUsers = Array.isArray(raw.users) ? raw.users.filter((u) => u?.user?.uid) : [];
                    if (importedUsers.length === 0) {
                      setErrorText('No valid user records in clipboard data.');
                      return;
                    }
                    await saveUserBundlesToDeviceDb(importedUsers);
                    setBundles(importedUsers);
                    const token = await authUser?.getIdToken();
                    if (token) {
                      await fetch('/api/admin/storage/push-all', {
                        method: 'POST',
                        headers: {
                          'Content-Type': 'application/json',
                          Authorization: `Bearer ${token}`,
                        },
                        body: JSON.stringify({ bundles: importedUsers }),
                      }).catch(() => {});
                    }
                    setNotice(`Imported and restored ${importedUsers.length} user record(s) from clipboard!`);
                  } catch {
                    setErrorText('Could not parse JSON from clipboard.');
                  }
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap cursor-pointer dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                <span>Paste &amp; Restore From Clipboard</span>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                onChange={(e) => void handleImportArchiveFile(e)}
                className="hidden"
              />
            </div>
          </section>

          {/* Configurable Database Settings */}
          <form
            onSubmit={(e) => void handleSaveConfig(e)}
            className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 lg:col-span-6 dark:border-slate-800 dark:bg-[#111827]"
          >
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                Database &amp; Serving Configuration
              </h2>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Choose whether your connected device acts as the primary database instead of Firebase or alongside it.
              </p>
            </div>

            <div className="space-y-2">
              <span className="block text-xs font-medium text-slate-700 dark:text-slate-200">
                Backend Storage Mode
              </span>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                {(
                  [
                    {
                      id: 'device_primary',
                      label: 'Device Primary',
                      hint: 'Reads & writes go to this device',
                    },
                    {
                      id: 'dual_sync',
                      label: 'Firebase + Device',
                      hint: 'Mirrors live to both stores',
                    },
                    {
                      id: 'device_backup_only',
                      label: 'Backup Vault',
                      hint: 'Firebase primary + device backup',
                    },
                  ] as Array<{ id: AdminStorageMode; label: string; hint: string }>
                ).map((mode) => (
                  <button
                    key={mode.id}
                    type="button"
                    onClick={() => setConfig((c) => ({ ...c, storageMode: mode.id }))}
                    className={`rounded-xl border p-2.5 text-left cursor-pointer ${
                      config.storageMode === mode.id
                        ? 'border-[#7C68EE] bg-[#F4F1FF] text-slate-900 dark:bg-[#7C68EE]/20 dark:text-white'
                        : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
                    }`}
                  >
                    <div className="text-xs font-semibold">{mode.label}</div>
                    <div className="mt-0.5 text-[10.5px] text-slate-500 dark:text-slate-400">
                      {mode.hint}
                    </div>
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block space-y-1 text-xs">
                <span className="font-medium text-slate-700 dark:text-slate-200">Device Name</span>
                <input
                  type="text"
                  value={config.deviceNodeLabel}
                  onChange={(e) => setConfig((c) => ({ ...c, deviceNodeLabel: e.target.value }))}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                />
              </label>
              <label className="block space-y-1 text-xs">
                <span className="font-medium text-slate-700 dark:text-slate-200">Full Reconcile Interval</span>
                <select
                  value={config.autoSyncIntervalSec}
                  onChange={(e) =>
                    setConfig((c) => ({ ...c, autoSyncIntervalSec: Number(e.target.value) }))
                  }
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                >
                  <option value={15}>Every 15 seconds</option>
                  <option value={30}>Every 30 seconds</option>
                  <option value={60}>Every 60 seconds</option>
                  <option value={0}>Live relay only</option>
                </select>
              </label>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block space-y-1 text-xs">
                <span className="font-medium text-slate-700 dark:text-slate-200">
                  Max Apps Per User
                </span>
                <input
                  type="number"
                  min={1}
                  max={5000}
                  value={config.defaultUserMaxApps}
                  onChange={(e) =>
                    setConfig((c) => ({ ...c, defaultUserMaxApps: Number(e.target.value) || 50 }))
                  }
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs tabular-nums text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                />
              </label>

              <label className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs dark:border-slate-700">
                <span className="font-medium text-slate-700 dark:text-slate-200">
                  Allow New User Signups
                </span>
                <input
                  type="checkbox"
                  checked={config.allowNewUsers}
                  onChange={(e) => setConfig((c) => ({ ...c, allowNewUsers: e.target.checked }))}
                  className="h-4 w-4 accent-[#7C68EE]"
                />
              </label>
            </div>

            <div className="pt-2 border-t border-slate-100 dark:border-slate-800 mt-3 space-y-3">
              <div>
                <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                  AI Studio &lt;-&gt; Vercel Remote Bridge
                </div>
                <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                  To pull your projects into Vercel automatically, set Vercel&apos;s <code className="font-mono text-[#6D5DF6]">CORTEX_DEVICE_BRIDGE_URL</code> to your AI Studio URL.
                </p>
              </div>

              {/* Direct 1-Click Sync */}
              <div className="rounded-xl border border-indigo-200/60 bg-indigo-50/50 p-3 space-y-2 dark:border-indigo-900/40 dark:bg-indigo-950/20">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11.5px] font-semibold text-indigo-950 dark:text-indigo-200">
                    Direct Sync Projects From AI Studio URL
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleSyncFromExternalUrl()}
                    disabled={syncingExternal}
                    className="inline-flex items-center gap-1 rounded-md bg-[#6D5DF6] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-600 disabled:opacity-50 cursor-pointer"
                  >
                    <RefreshCw className={`h-3 w-3 ${syncingExternal ? 'animate-spin' : ''}`} />
                    <span>{syncingExternal ? 'Pulling...' : 'Sync All Projects Now'}</span>
                  </button>
                </div>
                <input
                  type="url"
                  value={externalBridgeUrl}
                  onChange={(e) => setExternalBridgeUrl(e.target.value)}
                  placeholder="https://ais-pre-...run.app"
                  className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-[11px] text-slate-800 focus:border-[#6D5DF6] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                />
              </div>

              {/* Environment Variable Setup */}
              <div className="flex justify-between items-center pt-1">
                <div>
                  <div className="text-xs font-medium text-slate-800 dark:text-slate-200">Vercel Environment Setup</div>
                  <div className="text-[10.5px] text-slate-500 dark:text-slate-400">
                    {config.remoteBridgeHasToken ? 'Bridge token is ready' : 'Generate token to link Vercel server'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    if (!authUser || !isAuthorized) return;
                    const token = await authUser.getIdToken();
                    const res = await fetch('/api/admin/storage/generate-token', {
                      method: 'POST',
                      headers: { Authorization: `Bearer ${token}` },
                    });
                    const data = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
                    if (data.token) {
                      setConfig((c) => ({ ...c, remoteBridgeHasToken: true }));
                      const aiStudioOrigin = 'https://ais-pre-mj4hbym75bnuowrspbjfl3-24420755510.asia-southeast1.run.app';
                      const combined = `CORTEX_DEVICE_BRIDGE_URL=${aiStudioOrigin}\nCORTEX_DEVICE_BRIDGE_TOKEN=${data.token}`;
                      await navigator.clipboard.writeText(combined).catch(() => {});
                      setNotice(`Copied Vercel env vars! Set CORTEX_DEVICE_BRIDGE_URL to your AI Studio URL.`);
                    } else {
                      setErrorText(data.error || 'Failed to generate token');
                    }
                  }}
                  className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 cursor-pointer"
                >
                  Copy Vercel Env Vars
                </button>
              </div>

              <div className="rounded-lg bg-slate-50 p-2 font-mono text-[10.5px] text-slate-600 select-all dark:bg-slate-900 dark:text-slate-300">
                <div>CORTEX_DEVICE_BRIDGE_URL = https://ais-pre-mj4hbym75bnuowrspbjfl3-24420755510.asia-southeast1.run.app</div>
              </div>
            </div>

            <div className="flex justify-end pt-1">
              <button
                type="submit"
                disabled={savingConfig}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#111827] px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap disabled:opacity-50 cursor-pointer dark:bg-[#7C68EE] dark:hover:bg-[#6D5DF6]"
              >
                <Check className="h-3.5 w-3.5" />
                <span>{savingConfig ? 'Saving...' : 'Save Configuration'}</span>
              </button>
            </div>
          </form>
        </div>

        {/* Live Device Backend I/O Stream */}
        <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Activity className="h-4 w-4 text-[#6D5DF6] dark:text-[#A78BFA]" />
              <h2 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Live Device Backend I/O Stream
              </h2>
            </div>
            <span className="font-mono text-[11px] text-slate-400">
              {ioLogs.length} recent operation(s)
            </span>
          </div>
          {ioLogs.length === 0 ? (
            <p className="mt-2.5 text-xs text-slate-400">
              Listening for live user saves, MCP tool reads/writes, and chat session updates...
            </p>
          ) : (
            <div className="mt-3 max-h-40 divide-y divide-slate-100 overflow-y-auto rounded-xl border border-slate-200 text-xs dark:divide-slate-800 dark:border-slate-800">
              {ioLogs.slice(0, 12).map((ev) => (
                <div key={ev.id} className="flex items-center justify-between gap-3 px-3 py-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="font-mono text-[10.5px] uppercase font-semibold text-[#6D5DF6] dark:text-[#A78BFA]">
                      {ev.op}
                    </span>
                    <span className="truncate font-medium text-slate-800 dark:text-slate-200">
                      {ev.detail}
                    </span>
                    <span className="hidden sm:inline truncate font-mono text-[11px] text-slate-400">
                      · {ev.target}
                    </span>
                  </div>
                  <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-slate-400">
                    {new Date(ev.timestamp).toLocaleTimeString()}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Row 2: Connected Users Management */}
        <section className="rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-[#111827]">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4 dark:border-slate-800">
            <div className="flex items-center gap-2">
              <Users className="h-4 w-4 text-[#6D5DF6] dark:text-[#A78BFA]" />
              <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                User Database Management ({filteredBundles.length})
              </h2>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs dark:border-slate-700 dark:bg-slate-900">
                {(['all', 'active', 'suspended'] as const).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setStatusFilter(tab)}
                    className={`rounded-md px-2.5 py-1 capitalize font-medium whitespace-nowrap cursor-pointer ${
                      statusFilter === tab
                        ? 'bg-white text-slate-900 shadow-2xs dark:bg-[#7C68EE] dark:text-white'
                        : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                    }`}
                  >
                    {tab}
                  </button>
                ))}
              </div>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search user email or UID..."
                  className="w-52 rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                />
              </div>
            </div>
          </div>

          {loading ? (
            <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
              Loading user database from server and device storage...
            </div>
          ) : filteredBundles.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
              No matching users recorded yet. User apps, sessions, and logs will stream directly here as people sign in and build.
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {filteredBundles.map((b) => {
                const isAdminSelf = b.user.email.toLowerCase() === ADMIN_OWNER_EMAIL;
                const sessCount = b.sessions?.length ?? b.user.sessionCount ?? 0;
                return (
                  <div
                    key={b.user.uid}
                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 hover:bg-slate-50/70 dark:hover:bg-slate-900/40"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          {b.user.displayName}
                        </span>
                        <span className="text-slate-400">·</span>
                        <span className="font-mono text-slate-600 dark:text-slate-300">
                          {b.user.email}
                        </span>
                        <span className="text-slate-400">·</span>
                        <span
                          className={
                            b.user.suspended
                              ? 'font-medium text-rose-600 dark:text-rose-400'
                              : 'font-medium text-emerald-600 dark:text-emerald-400'
                          }
                        >
                          {b.user.suspended ? 'Suspended' : isAdminSelf ? 'Admin Owner' : 'Active'}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] tabular-nums text-slate-400">
                        <span>UID: {b.user.uid.slice(0, 16)}</span>
                        <span>·</span>
                        <span>{b.apps.length} apps</span>
                        <span>·</span>
                        <span>{sessCount} chats</span>
                        <span>·</span>
                        <span>{b.activities.length} activities</span>
                        <span>·</span>
                        <span>{b.customMcps.length} custom MCPs</span>
                        <span>·</span>
                        <span>Seen {new Date(b.user.lastSeenAt).toLocaleString()}</span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedUid(b.user.uid);
                          setNotesDraft(b.user.notes || '');
                          setMaxAppsDraft(b.user.maxAppsOverride ? String(b.user.maxAppsOverride) : '');
                        }}
                        className="rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        Inspect Data
                      </button>
                      <button
                        type="button"
                        disabled={busyUid === b.user.uid}
                        onClick={() => void handlePushSingleUser(b)}
                        className="rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-[#6D5DF6] hover:bg-slate-50 whitespace-nowrap disabled:opacity-50 cursor-pointer dark:border-slate-700 dark:text-[#A78BFA] dark:hover:bg-slate-800"
                      >
                        Serve to Live
                      </button>
                      {!isAdminSelf && (
                        <>
                          <button
                            type="button"
                            disabled={busyUid === b.user.uid}
                            onClick={() => void handleToggleSuspendUser(b)}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 whitespace-nowrap disabled:opacity-50 cursor-pointer dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                          >
                            {b.user.suspended ? (
                              <>
                                <PlayCircle className="h-3 w-3 text-emerald-600" />
                                <span>Activate</span>
                              </>
                            ) : (
                              <>
                                <PauseCircle className="h-3 w-3 text-amber-600" />
                                <span>Pause</span>
                              </>
                            )}
                          </button>
                          <button
                            type="button"
                            disabled={busyUid === b.user.uid}
                            onClick={() => void handleDeleteUser(b)}
                            className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 cursor-pointer dark:hover:bg-rose-950/30"
                            title="Delete user stored records"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </main>

      {/* Inspect User Drawer / Modal */}
      {selectedBundle && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-sm">
          <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-[#111827]">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
              <div>
                <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  {selectedBundle.user.displayName} · {selectedBundle.user.email}
                </h3>
                <div className="font-mono text-[11px] text-slate-400">{selectedBundle.user.uid}</div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedUid(null)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="font-medium text-slate-700 dark:text-slate-200">
                    User Max Apps Override
                  </span>
                  <input
                    type="number"
                    min={1}
                    max={5000}
                    value={maxAppsDraft}
                    onChange={(e) => setMaxAppsDraft(e.target.value)}
                    placeholder={`Default (${config.defaultUserMaxApps})`}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="font-medium text-slate-700 dark:text-slate-200">Admin Note</span>
                  <input
                    type="text"
                    value={notesDraft}
                    onChange={(e) => setNotesDraft(e.target.value)}
                    placeholder="Notes about this user's storage"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-[#7C68EE] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  />
                </label>
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={busyUid === selectedBundle.user.uid}
                  onClick={() => void handleSaveUserPolicy()}
                  className="rounded-lg bg-[#111827] px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 cursor-pointer dark:bg-[#7C68EE]"
                >
                  Save User Policy
                </button>
              </div>

              <div className="space-y-2 border-t border-slate-100 pt-3 dark:border-slate-800">
                <h4 className="font-display text-xs font-semibold text-slate-900 dark:text-slate-100">
                  Apps Stored on Device ({selectedBundle.apps.length})
                </h4>
                {selectedBundle.apps.length === 0 ? (
                  <p className="text-slate-400">No saved apps recorded for this user.</p>
                ) : (
                  <div className="divide-y divide-slate-100 rounded-xl border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                    {selectedBundle.apps.map((app) => (
                      <div key={app.id} className="flex items-center justify-between gap-2 px-3 py-2">
                        <div className="min-w-0">
                          <div className="truncate font-medium text-slate-800 dark:text-slate-200">
                            {app.name}
                          </div>
                          <div className="truncate font-mono text-[10.5px] text-slate-400">
                            {app.id} · {Object.keys(app.files || {}).length} files · {app.source}
                          </div>
                        </div>
                        <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-slate-400">
                          {new Date(app.updatedAt).toLocaleDateString()}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="space-y-2 border-t border-slate-100 pt-3 dark:border-slate-800">
                <h4 className="font-display text-xs font-semibold text-slate-900 dark:text-slate-100">
                  Saved Chat Sessions ({selectedBundle.sessions?.length ?? 0})
                </h4>
                {!selectedBundle.sessions || selectedBundle.sessions.length === 0 ? (
                  <p className="text-slate-400">No saved sessions recorded for this user yet.</p>
                ) : (
                  <div className="max-h-36 divide-y divide-slate-100 overflow-y-auto rounded-xl border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                    {selectedBundle.sessions.map((sess) => (
                      <div key={sess.id} className="flex items-center justify-between gap-2 px-3 py-2">
                        <div className="min-w-0">
                          <div className="truncate font-medium text-slate-800 dark:text-slate-200">
                            {sess.title || 'Chat Session'}
                          </div>
                          <div className="font-mono text-[10.5px] text-slate-400">
                            {sess.messages?.length ?? 0} messages · {Object.keys(sess.files || {}).length} files
                          </div>
                        </div>
                        <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-slate-400">
                          {new Date(sess.updatedAt).toLocaleDateString()}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="space-y-2 border-t border-slate-100 pt-3 dark:border-slate-800">
                <h4 className="font-display text-xs font-semibold text-slate-900 dark:text-slate-100">
                  Recent Activities ({selectedBundle.activities.length})
                </h4>
                {selectedBundle.activities.length === 0 ? (
                  <p className="text-slate-400">No activities recorded yet.</p>
                ) : (
                  <div className="max-h-40 divide-y divide-slate-100 overflow-y-auto rounded-xl border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                    {selectedBundle.activities.slice(0, 15).map((act) => (
                      <div key={act.id} className="px-3 py-2">
                        <div className="font-medium text-slate-800 dark:text-slate-200">
                          {act.summary}
                        </div>
                        <div className="font-mono text-[10.5px] text-slate-400">
                          {act.clientName} · {act.toolName} · {new Date(act.createdAt).toLocaleString()}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
