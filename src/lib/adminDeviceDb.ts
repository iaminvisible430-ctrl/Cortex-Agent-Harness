import type {
  AdminStorageConfig,
  AdminUserBundle,
  DeviceBackendMutation,
} from '../../shared/types.ts';

const DB_NAME = 'cortex_admin_device_db_v1';
const DB_VERSION = 1;
const STORE_USERS = 'users';
const STORE_META = 'meta';

export interface DeviceDirectoryHandleLike {
  name: string;
  getFileHandle: (
    name: string,
    opts?: { create?: boolean },
  ) => Promise<{
    createWritable: () => Promise<{ write: (data: string) => Promise<void>; close: () => Promise<void> }>;
    getFile: () => Promise<{ text: () => Promise<string> }>;
  }>;
  getDirectoryHandle: (
    name: string,
    opts?: { create?: boolean },
  ) => Promise<DeviceDirectoryHandleLike>;
  removeEntry?: (name: string) => Promise<void>;
  values?: () => AsyncIterable<{ kind: 'file' | 'directory'; name: string }>;
}

export interface DeviceStorageMetrics {
  persisted: boolean;
  usageBytes: number;
  quotaBytes: number;
  deviceType: 'phone' | 'desktop';
  folderSyncSupported: boolean;
}

function openAdminDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = window.indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_USERS)) {
        db.createObjectStore(STORE_USERS, { keyPath: 'user.uid' });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB unavailable on this device.'));
  });
}

export function isFolderSyncSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function'
  );
}

export async function inspectAndPersistDeviceStorage(): Promise<DeviceStorageMetrics> {
  let persisted = false;
  let usageBytes = 0;
  let quotaBytes = 0;

  if (typeof navigator !== 'undefined' && navigator.storage) {
    try {
      if (typeof navigator.storage.persisted === 'function') {
        persisted = await navigator.storage.persisted();
      }
      if (!persisted && typeof navigator.storage.persist === 'function') {
        persisted = await navigator.storage.persist();
      }
      if (typeof navigator.storage.estimate === 'function') {
        const est = await navigator.storage.estimate();
        usageBytes = est.usage ?? 0;
        quotaBytes = est.quota ?? 0;
      }
    } catch {
      // Ignore storage estimate denial on restricted browsers
    }
  }

  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const isPhone = /Android|iPhone|iPad|iPod|Mobile/i.test(ua);

  return {
    persisted,
    usageBytes,
    quotaBytes,
    deviceType: isPhone ? 'phone' : 'desktop',
    folderSyncSupported: isFolderSyncSupported(),
  };
}

export async function saveMetaToDeviceDb<T>(key: string, value: T): Promise<void> {
  const db = await openAdminDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_META, 'readwrite');
    tx.objectStore(STORE_META).put({ key, value, updatedAt: Date.now() });
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function loadMetaFromDeviceDb<T>(key: string): Promise<T | null> {
  const db = await openAdminDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_META, 'readonly');
    const req = tx.objectStore(STORE_META).get(key);
    req.onsuccess = () => {
      db.close();
      const row = req.result as { value?: T } | undefined;
      resolve(row?.value ?? null);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

export async function loadUserBundleFromDeviceDb(uid: string): Promise<AdminUserBundle | null> {
  if (!uid) return null;
  const db = await openAdminDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_USERS, 'readonly');
    const req = tx.objectStore(STORE_USERS).get(uid);
    req.onsuccess = () => {
      db.close();
      resolve((req.result as AdminUserBundle | undefined) ?? null);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

export async function saveSingleUserBundleToDeviceDb(bundle: AdminUserBundle): Promise<void> {
  if (!bundle?.user?.uid) return;
  const db = await openAdminDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_USERS, 'readwrite');
    tx.objectStore(STORE_USERS).put(bundle);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function saveUserBundlesToDeviceDb(bundles: AdminUserBundle[]): Promise<void> {
  const db = await openAdminDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_USERS, 'readwrite');
    const store = tx.objectStore(STORE_USERS);
    for (const bundle of bundles) {
      if (bundle?.user?.uid) {
        store.put(bundle);
      }
    }
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function loadAllUserBundlesFromDeviceDb(): Promise<AdminUserBundle[]> {
  const db = await openAdminDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_USERS, 'readonly');
    const req = tx.objectStore(STORE_USERS).getAll();
    req.onsuccess = () => {
      db.close();
      const rows = (req.result as AdminUserBundle[]) ?? [];
      rows.sort((a, b) => (b.user?.lastSeenAt ?? 0) - (a.user?.lastSeenAt ?? 0));
      resolve(rows);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

export async function deleteUserBundleFromDeviceDb(uid: string): Promise<void> {
  const db = await openAdminDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_USERS, 'readwrite');
    tx.objectStore(STORE_USERS).delete(uid);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

function makeEmptyBundle(uid: string, now: number): AdminUserBundle {
  return {
    user: {
      uid,
      email: uid === 'local_workspace' ? 'local_workspace@device' : `${uid.slice(0, 10)}@user`,
      displayName: uid === 'local_workspace' ? 'Local Workspace' : 'Cortex User',
      firstSeenAt: now,
      lastSeenAt: now,
      appCount: 0,
      activityCount: 0,
      customMcpCount: 0,
      sessionCount: 0,
    },
    apps: [],
    activities: [],
    customMcps: [],
    sessions: [],
    exportedAt: now,
  };
}

function recomputeBundleCounts(bundle: AdminUserBundle, now: number): AdminUserBundle {
  const sessions = Array.isArray(bundle.sessions) ? bundle.sessions : [];
  return {
    ...bundle,
    sessions,
    exportedAt: now,
    user: {
      ...bundle.user,
      appCount: bundle.apps.length,
      activityCount: bundle.activities.length,
      customMcpCount: bundle.customMcps.length,
      sessionCount: sessions.length,
    },
  };
}

export async function applyMutationToDeviceDb(
  mutation: DeviceBackendMutation,
): Promise<{ bundle: AdminUserBundle | null; summary: string }> {
  const now = mutation.timestamp || Date.now();
  if (mutation.type === 'delete_user') {
    await deleteUserBundleFromDeviceDb(mutation.uid);
    return { bundle: null, summary: `Deleted user ${mutation.uid.slice(0, 12)}` };
  }

  let cur = (await loadUserBundleFromDeviceDb(mutation.uid)) ?? makeEmptyBundle(mutation.uid, now);
  let summary = 'Updated user database';

  switch (mutation.type) {
    case 'upsert_user_meta': {
      cur = {
        ...cur,
        user: {
          ...cur.user,
          ...mutation.user,
          uid: mutation.uid,
          lastSeenAt: Math.max(cur.user.lastSeenAt ?? 0, mutation.user.lastSeenAt ?? now),
        },
      };
      summary = `User profile: ${cur.user.email}`;
      break;
    }
    case 'upsert_app': {
      const nextApps = [
        mutation.app,
        ...cur.apps.filter((a) => a.id !== mutation.app.id),
      ].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      cur = { ...cur, apps: nextApps, user: { ...cur.user, lastSeenAt: now } };
      summary = `Saved app "${mutation.app.name}"`;
      break;
    }
    case 'delete_app': {
      cur = {
        ...cur,
        apps: cur.apps.filter((a) => a.id !== mutation.appId),
        user: { ...cur.user, lastSeenAt: now },
      };
      summary = `Deleted app ${mutation.appId}`;
      break;
    }
    case 'append_activity': {
      const nextActs = [
        mutation.activity,
        ...cur.activities.filter((a) => a.id !== mutation.activity.id),
      ]
        .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
        .slice(0, 80);
      cur = { ...cur, activities: nextActs, user: { ...cur.user, lastSeenAt: now } };
      summary = `MCP log: ${mutation.activity.toolName}`;
      break;
    }
    case 'save_custom_mcps': {
      cur = {
        ...cur,
        customMcps: mutation.customMcps,
        user: { ...cur.user, lastSeenAt: now },
      };
      summary = `Updated custom MCPs (${mutation.customMcps.length})`;
      break;
    }
    case 'upsert_session': {
      const prevSessions = Array.isArray(cur.sessions) ? cur.sessions : [];
      const nextSessions = [
        mutation.session,
        ...prevSessions.filter((s) => s.id !== mutation.session.id),
      ]
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        .slice(0, 30);
      cur = { ...cur, sessions: nextSessions, user: { ...cur.user, lastSeenAt: now } };
      summary = `Saved chat "${mutation.session.title || 'Session'}"`;
      break;
    }
    case 'delete_session': {
      const prevSessions = Array.isArray(cur.sessions) ? cur.sessions : [];
      cur = {
        ...cur,
        sessions: prevSessions.filter((s) => s.id !== mutation.sessionId),
        user: { ...cur.user, lastSeenAt: now },
      };
      summary = `Deleted chat ${mutation.sessionId}`;
      break;
    }
  }

  const finalized = recomputeBundleCounts(cur, now);
  await saveSingleUserBundleToDeviceDb(finalized);
  return { bundle: finalized, summary };
}

export async function pickDeviceStorageFolder(): Promise<DeviceDirectoryHandleLike> {
  const picker = (
    window as unknown as {
      showDirectoryPicker?: (opts?: { mode?: 'read' | 'readwrite' }) => Promise<DeviceDirectoryHandleLike>;
    }
  ).showDirectoryPicker;
  if (!picker) {
    throw new Error('Folder picker is not supported in this browser; IndexedDB Vault is active.');
  }
  return picker({ mode: 'readwrite' });
}

export async function writeSingleUserToDeviceFolder(
  rootDir: DeviceDirectoryHandleLike,
  bundle: AdminUserBundle,
): Promise<void> {
  const usersDir = await rootDir.getDirectoryHandle('users', { create: true });
  const safeUid = bundle.user.uid.replace(/[^a-zA-Z0-9_-]/g, '_');
  const fh = await usersDir.getFileHandle(`${safeUid}.json`, { create: true });
  const w = await fh.createWritable();
  await w.write(JSON.stringify(bundle, null, 2));
  await w.close();
}

export async function deleteUserFromDeviceFolder(
  rootDir: DeviceDirectoryHandleLike,
  uid: string,
): Promise<void> {
  try {
    const usersDir = await rootDir.getDirectoryHandle('users', { create: false });
    const safeUid = uid.replace(/[^a-zA-Z0-9_-]/g, '_');
    if (usersDir.removeEntry) {
      await usersDir.removeEntry(`${safeUid}.json`);
    }
  } catch {
    // Ignore missing entry
  }
}

export async function writeBundlesToDeviceFolder(
  rootDir: DeviceDirectoryHandleLike,
  config: AdminStorageConfig,
  bundles: AdminUserBundle[],
): Promise<number> {
  const usersDir = await rootDir.getDirectoryHandle('users', { create: true });

  const cfgHandle = await rootDir.getFileHandle('cortex-db-config.json', { create: true });
  const cfgWriter = await cfgHandle.createWritable();
  await cfgWriter.write(JSON.stringify(config, null, 2));
  await cfgWriter.close();

  const indexHandle = await rootDir.getFileHandle('cortex-users-index.json', { create: true });
  const indexWriter = await indexHandle.createWritable();
  await indexWriter.write(
    JSON.stringify(
      {
        updatedAt: Date.now(),
        totalUsers: bundles.length,
        users: bundles.map((b) => b.user),
      },
      null,
      2,
    ),
  );
  await indexWriter.close();

  let count = 0;
  for (const bundle of bundles) {
    const safeUid = bundle.user.uid.replace(/[^a-zA-Z0-9_-]/g, '_');
    const fh = await usersDir.getFileHandle(`${safeUid}.json`, { create: true });
    const w = await fh.createWritable();
    await w.write(JSON.stringify(bundle, null, 2));
    await w.close();
    count += 1;
  }
  return count;
}

export async function readBundlesFromDeviceFolder(
  rootDir: DeviceDirectoryHandleLike,
): Promise<AdminUserBundle[]> {
  const usersDir = await rootDir.getDirectoryHandle('users', { create: false });
  const bundles: AdminUserBundle[] = [];
  if (!usersDir.values) return bundles;

  for await (const entry of usersDir.values()) {
    if (entry.kind === 'file' && entry.name.endsWith('.json')) {
      const fh = await usersDir.getFileHandle(entry.name);
      const file = await fh.getFile();
      try {
        const parsed = JSON.parse(await file.text()) as AdminUserBundle;
        if (parsed?.user?.uid) bundles.push(parsed);
      } catch {
        // Skip invalid file
      }
    }
  }
  return bundles;
}

export function formatBytesCompact(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 10 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}
