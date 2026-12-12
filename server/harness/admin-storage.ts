import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AdminManagedUserRecord,
  AdminStorageConfig,
  AdminUserBundle,
  DeviceBackendMutation,
  DeviceBackendMutationInput,
  DeviceLiveStatus,
  DeviceRelayCommand,
  McpServerDefinition,
  SessionState,
} from '../../shared/types.ts';
import {
  clearUserAppsAndActivitiesForAdmin,
  getAllUserActivitiesSnapshotForAdmin,
  getAllUserAppsSnapshotForAdmin,
  restoreUserAppsAndActivitiesFromAdmin,
  type VerifiedAccountUser,
} from '../mcp/backend-mcp.ts';
import { sealSecretString, unsealSecretString, validatePublicHttpUrl } from '../mcp/core/contracts.ts';
import {
  loadSealedCustomRecordFromFirestoreRest,
  resolveFirebaseIdTokenForUid,
  saveSealedCustomRecordToFirestoreRest,
} from '../mcp/firestore-rest.ts';
import {
  deleteCustomMcpServerAsync,
  hydrateCustomMcpServersFromDevice,
  listCustomMcpServersAsync,
  listCustomMcpServersSync,
} from './custom-mcp.ts';

export const ADMIN_OWNER_EMAIL = 'tm702384@gmail.com';

const ADMIN_STORE_PATH = path.join('/tmp', 'cortex-admin-storage.json');
const ADMIN_QUEUE_PATH = path.join('/tmp', 'cortex-admin-pending-mutations.json');
const USER_SESSIONS_PATH = path.join('/tmp', 'cortex-user-sessions.json');

interface StoredUserMeta {
  uid: string;
  email: string;
  displayName: string;
  photoURL?: string;
  firstSeenAt: number;
  lastSeenAt: number;
  suspended?: boolean;
  maxAppsOverride?: number;
  notes?: string;
}

interface InternalAdminConfig extends AdminStorageConfig {
  sealedRemoteBridgeToken?: string;
}

interface PersistedAdminState {
  config: InternalAdminConfig;
  users: Record<string, StoredUserMeta>;
}

interface LiveDeviceConnection {
  id: string;
  label: string;
  connectedAt: number;
  lastHeartbeatAt: number;
  send: (cmd: DeviceRelayCommand) => void;
  close: () => void;
}

interface PendingRpcWaiter {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface GlobalAdminState {
  data?: PersistedAdminState;
  pendingMutations?: DeviceBackendMutation[];
  userSessions?: Map<string, Map<string, SessionState>>;
  deviceConn?: LiveDeviceConnection | null;
  pendingRpcs?: Map<string, PendingRpcWaiter>;
  readsServed?: number;
  writesSaved?: number;
  lastHydrateFromDeviceAt?: number;
}

const g = globalThis as unknown as { __cortexAdminStorage?: GlobalAdminState };
if (!g.__cortexAdminStorage) g.__cortexAdminStorage = {};
const globalHolder = g.__cortexAdminStorage;

function defaultAdminState(): PersistedAdminState {
  return {
    config: {
      storageMode: 'device_primary',
      autoSyncIntervalSec: 30,
      allowNewUsers: true,
      defaultUserMaxApps: 50,
      deviceNodeLabel: 'Admin Phone / Computer',
    },
    users: {},
  };
}

function getAdminState(): PersistedAdminState {
  if (!globalHolder.data) {
    let loaded: PersistedAdminState | null = null;
    try {
      if (fs.existsSync(ADMIN_STORE_PATH)) {
        const raw = JSON.parse(fs.readFileSync(ADMIN_STORE_PATH, 'utf8')) as PersistedAdminState;
        if (raw && raw.config && raw.users) {
          loaded = raw;
        }
      }
    } catch {
      // Ignore corrupt ephemeral state
    }
    globalHolder.data = loaded ?? defaultAdminState();
  }
  return globalHolder.data;
}

function persistAdminState(): void {
  try {
    fs.writeFileSync(ADMIN_STORE_PATH, JSON.stringify(getAdminState(), null, 2), 'utf8');
  } catch {
    // Ignore read-only environments
  }
}

function getPendingMutationsQueue(): DeviceBackendMutation[] {
  if (!globalHolder.pendingMutations) {
    let loaded: DeviceBackendMutation[] = [];
    try {
      if (fs.existsSync(ADMIN_QUEUE_PATH)) {
        const raw = JSON.parse(fs.readFileSync(ADMIN_QUEUE_PATH, 'utf8')) as DeviceBackendMutation[];
        if (Array.isArray(raw)) loaded = raw.slice(-400);
      }
    } catch {
      // Ignore corrupt queue
    }
    globalHolder.pendingMutations = loaded;
  }
  return globalHolder.pendingMutations;
}

function persistPendingMutationsQueue(): void {
  try {
    fs.writeFileSync(
      ADMIN_QUEUE_PATH,
      JSON.stringify(getPendingMutationsQueue().slice(-400)),
      'utf8',
    );
  } catch {
    // Ignore read-only environments
  }
}

function getUserSessionsMap(): Map<string, Map<string, SessionState>> {
  if (!globalHolder.userSessions) {
    globalHolder.userSessions = new Map();
    try {
      if (fs.existsSync(USER_SESSIONS_PATH)) {
        const raw = JSON.parse(fs.readFileSync(USER_SESSIONS_PATH, 'utf8')) as Record<
          string,
          SessionState[]
        >;
        for (const [uid, list] of Object.entries(raw)) {
          if (!Array.isArray(list)) continue;
          const m = new Map<string, SessionState>();
          for (const s of list) {
            if (s?.id) m.set(s.id, s);
          }
          globalHolder.userSessions.set(uid, m);
        }
      }
    } catch {
      // Ignore corrupt sessions file
    }
    if (globalHolder.userSessions.size === 0) {
      try {
        const seedPath = path.resolve(process.cwd(), 'server/data/cortex-seed-vault.json');
        if (fs.existsSync(seedPath)) {
          const raw = JSON.parse(fs.readFileSync(seedPath, 'utf8')) as {
            userSessions?: Record<string, SessionState[]>;
          };
          if (raw && raw.userSessions) {
            for (const [uid, list] of Object.entries(raw.userSessions)) {
              if (!Array.isArray(list)) continue;
              const m = new Map<string, SessionState>();
              for (const s of list) {
                if (s?.id) m.set(s.id, s);
              }
              globalHolder.userSessions.set(uid, m);
            }
          }
        }
      } catch {
        // Ignore seed errors
      }
    }
  }
  return globalHolder.userSessions;
}

function persistUserSessionsMap(): void {
  try {
    const out: Record<string, SessionState[]> = {};
    for (const [uid, inner] of getUserSessionsMap().entries()) {
      out[uid] = [...inner.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 30);
    }
    fs.writeFileSync(USER_SESSIONS_PATH, JSON.stringify(out), 'utf8');
  } catch {
    // Ignore read-only environments
  }
}

function getPendingRpcsMap(): Map<string, PendingRpcWaiter> {
  if (!globalHolder.pendingRpcs) {
    globalHolder.pendingRpcs = new Map();
  }
  return globalHolder.pendingRpcs;
}

export function isAuthorizedAdminUser(user: VerifiedAccountUser | null): boolean {
  if (!user || !user.email) return false;
  if (user.emailVerified !== true) return false;
  return user.email.trim().toLowerCase() === ADMIN_OWNER_EMAIL;
}

export function getPublicAdminStorageConfig(): AdminStorageConfig {
  const { sealedRemoteBridgeToken, ...rest } = getAdminState().config;
  return {
    ...rest,
    remoteBridgeHasToken: Boolean(sealedRemoteBridgeToken),
  };
}

export function isLiveDeviceConnected(): boolean {
  const conn = globalHolder.deviceConn;
  if (!conn) return false;
  return Date.now() - conn.lastHeartbeatAt < 45_000;
}

export function shouldSkipFirestoreForUserWrites(): boolean {
  return getAdminState().config.storageMode === 'device_primary';
}

export function shouldDeviceServeReads(): boolean {
  return getAdminState().config.storageMode === 'device_primary' && isLiveDeviceConnected();
}

export function getLiveDeviceStatus(): DeviceLiveStatus {
  const conn = globalHolder.deviceConn;
  const cfg = getAdminState().config;
  return {
    online: isLiveDeviceConnected(),
    deviceLabel: conn?.label || cfg.deviceNodeLabel || 'Admin Phone / Computer',
    ...(conn ? { connectedAt: conn.connectedAt, lastHeartbeatAt: conn.lastHeartbeatAt } : {}),
    readsServed: globalHolder.readsServed ?? 0,
    writesSaved: globalHolder.writesSaved ?? 0,
    pendingQueueLength: getPendingMutationsQueue().length,
    storageMode: cfg.storageMode,
  };
}

export function registerLiveDeviceConnection(
  deviceLabel: string,
  send: (cmd: DeviceRelayCommand) => void,
  close: () => void,
): {
  connectionId: string;
  hello: Extract<DeviceRelayCommand, { type: 'hello' }>;
  touchHeartbeat: () => void;
  unregister: () => void;
} {
  if (globalHolder.deviceConn) {
    try {
      globalHolder.deviceConn.close();
    } catch {
      // Ignore prior stream close errors
    }
  }
  const connectionId = `dev_${randomUUID().slice(0, 10)}`;
  const now = Date.now();
  const cleanLabel = deviceLabel.trim().slice(0, 80) || getAdminState().config.deviceNodeLabel || 'Admin Device';
  const conn: LiveDeviceConnection = {
    id: connectionId,
    label: cleanLabel,
    connectedAt: now,
    lastHeartbeatAt: now,
    send,
    close,
  };
  globalHolder.deviceConn = conn;
  getAdminState().config.deviceNodeLabel = cleanLabel;
  persistAdminState();

  const allApps = getAllUserAppsSnapshotForAdmin();
  const totalServerApps = Object.values(allApps).reduce((sum, list) => sum + list.length, 0);
  const hydrateRequested =
    getAdminState().config.storageMode === 'device_primary' || totalServerApps === 0;

  const hello: Extract<DeviceRelayCommand, { type: 'hello' }> = {
    reqId: `hello_${randomUUID().slice(0, 8)}`,
    type: 'hello',
    pendingMutations: [...getPendingMutationsQueue()],
    config: getPublicAdminStorageConfig(),
    hydrateRequested,
  };

  return {
    connectionId,
    hello,
    touchHeartbeat: () => {
      if (globalHolder.deviceConn?.id === connectionId) {
        globalHolder.deviceConn.lastHeartbeatAt = Date.now();
      }
    },
    unregister: () => {
      if (globalHolder.deviceConn?.id === connectionId) {
        globalHolder.deviceConn = null;
      }
    },
  };
}

export function ackPendingDeviceMutations(mutationIds: string[]): number {
  if (!Array.isArray(mutationIds) || mutationIds.length === 0) return 0;
  const ackSet = new Set(mutationIds.map((id) => String(id)));
  const queue = getPendingMutationsQueue();
  const before = queue.length;
  const remaining = queue.filter((m) => !ackSet.has(m.id));
  globalHolder.pendingMutations = remaining;
  persistPendingMutationsQueue();
  const cleared = before - remaining.length;
  if (cleared > 0) {
    globalHolder.writesSaved = (globalHolder.writesSaved ?? 0) + cleared;
    getAdminState().config.lastDeviceSyncAt = Date.now();
    persistAdminState();
  }
  return cleared;
}

export function resolveDeviceRelayReply(
  reqId: string,
  payload: { ok?: boolean; error?: string; result?: unknown },
): boolean {
  const waiter = getPendingRpcsMap().get(reqId);
  if (!waiter) return false;
  getPendingRpcsMap().delete(reqId);
  clearTimeout(waiter.timer);
  if (globalHolder.deviceConn) {
    globalHolder.deviceConn.lastHeartbeatAt = Date.now();
  }
  if (payload.ok === false) {
    waiter.reject(new Error(payload.error || 'Device storage operation failed'));
  } else {
    waiter.resolve(payload.result);
  }
  return true;
}

function sendDeviceRpc<T>(
  cmd: DeviceRelayCommand,
  timeoutMs = 1800,
): Promise<T> {
  const conn = globalHolder.deviceConn;
  if (!conn || !isLiveDeviceConnected()) {
    return Promise.reject(new Error('Admin device is not currently connected.'));
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      getPendingRpcsMap().delete(cmd.reqId);
      reject(new Error('Admin device RPC timed out.'));
    }, timeoutMs);
    getPendingRpcsMap().set(cmd.reqId, {
      resolve: (val) => resolve(val as T),
      reject,
      timer,
    });
    try {
      conn.send(cmd);
    } catch (err) {
      clearTimeout(timer);
      getPendingRpcsMap().delete(cmd.reqId);
      reject(err instanceof Error ? err : new Error('Failed writing to device relay stream.'));
    }
  });
}

function enqueuePendingMutation(mutation: DeviceBackendMutation): void {
  const queue = getPendingMutationsQueue();
  if (!queue.some((m) => m.id === mutation.id)) {
    queue.push(mutation);
    if (queue.length > 400) {
      queue.splice(0, queue.length - 400);
    }
    persistPendingMutationsQueue();
  }
}

export function notifyDeviceMutation(
  body: DeviceBackendMutationInput,
): void {
  void notifyDeviceMutationAsync(body);
}

export async function notifyDeviceMutationAsync(
  body: DeviceBackendMutationInput,
): Promise<{ deliveredToDevice: boolean; queued: boolean }> {
  const mutation = {
    ...body,
    id: `mut_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
    timestamp: Date.now(),
  } as DeviceBackendMutation;

  void forwardMutationToUpstreamBridge(mutation);

  if (!isLiveDeviceConnected()) {
    enqueuePendingMutation(mutation);
    return { deliveredToDevice: false, queued: true };
  }

  try {
    await sendDeviceRpc(
      {
        reqId: `rpc_${mutation.id}`,
        type: 'write_mutation',
        mutation,
      },
      1200,
    );
    globalHolder.writesSaved = (globalHolder.writesSaved ?? 0) + 1;
    getAdminState().config.lastDeviceSyncAt = Date.now();
    persistAdminState();
    return { deliveredToDevice: true, queued: false };
  } catch {
    enqueuePendingMutation(mutation);
    return { deliveredToDevice: false, queued: true };
  }
}

export async function hydrateUserFromLiveDevice(uid: string): Promise<boolean> {
  if (!uid || !isLiveDeviceConnected()) return false;
  try {
    const bundle = await sendDeviceRpc<AdminUserBundle | null>(
      {
        reqId: `read_${randomUUID().slice(0, 10)}`,
        type: 'read_user_bundle',
        uid,
      },
      2000,
    );
    if (!bundle || !bundle.user || bundle.user.uid !== uid) {
      return false;
    }
    globalHolder.readsServed = (globalHolder.readsServed ?? 0) + 1;
    await restoreUserBundleFromAdminDevice(bundle);
    return true;
  } catch {
    return false;
  }
}

export async function hydrateAdminStorageFromCloud(
  adminUid: string,
  fbIdToken?: string | null,
): Promise<void> {
  const token = fbIdToken || (await resolveFirebaseIdTokenForUid(adminUid));
  if (!token) return;
  const sealed = await loadSealedCustomRecordFromFirestoreRest(adminUid, 'admin_storage_config_v1', token);
  if (!sealed) return;
  const plain = unsealSecretString(sealed);
  if (!plain) return;
  try {
    const parsed = JSON.parse(plain) as PersistedAdminState;
    if (!parsed?.config) return;
    const cur = getAdminState();
    cur.config = { ...cur.config, ...parsed.config };
    for (const [uid, u] of Object.entries(parsed.users ?? {})) {
      const existing = cur.users[uid];
      if (!existing || u.lastSeenAt >= existing.lastSeenAt) {
        cur.users[uid] = u;
      }
    }
    persistAdminState();
  } catch {
    // Ignore malformed payload
  }
}

export async function syncAdminStorageToCloud(
  adminUid: string,
  fbIdToken?: string | null,
): Promise<void> {
  const token = fbIdToken || (await resolveFirebaseIdTokenForUid(adminUid));
  if (!token) return;
  const state = getAdminState();
  const compact: PersistedAdminState = {
    config: state.config,
    users: Object.fromEntries(Object.entries(state.users).slice(0, 60)),
  };
  const sealed = sealSecretString(JSON.stringify(compact));
  if (sealed.length <= 3900) {
    await saveSealedCustomRecordToFirestoreRest(
      adminUid,
      'admin_storage_config_v1',
      '__admin_storage',
      sealed,
      token,
    );
  }
}

export function recordManagedUserLogin(user: VerifiedAccountUser): StoredUserMeta {
  const state = getAdminState();
  const now = Date.now();
  const prev = state.users[user.uid];
  const next: StoredUserMeta = {
    uid: user.uid,
    email: user.email,
    displayName: user.displayName || prev?.displayName || user.email.split('@')[0] || 'User',
    ...(user.photoURL ? { photoURL: user.photoURL } : prev?.photoURL ? { photoURL: prev.photoURL } : {}),
    firstSeenAt: prev?.firstSeenAt ?? now,
    lastSeenAt: now,
    ...(prev?.suspended !== undefined ? { suspended: prev.suspended } : {}),
    ...(prev?.maxAppsOverride !== undefined ? { maxAppsOverride: prev.maxAppsOverride } : {}),
    ...(prev?.notes !== undefined ? { notes: prev.notes } : {}),
  };
  state.users[user.uid] = next;
  persistAdminState();

  notifyDeviceMutation({
    type: 'upsert_user_meta',
    uid: user.uid,
    user: {
      uid: next.uid,
      email: next.email,
      displayName: next.displayName,
      photoURL: next.photoURL,
      firstSeenAt: next.firstSeenAt,
      lastSeenAt: next.lastSeenAt,
      suspended: next.suspended,
      maxAppsOverride: next.maxAppsOverride,
      notes: next.notes,
    },
  });

  return next;
}

export function checkUserWriteAllowed(uid: string): {
  allowed: boolean;
  reason?: string;
  maxApps: number;
} {
  const state = getAdminState();
  const meta = state.users[uid];
  if (meta?.email?.toLowerCase() === ADMIN_OWNER_EMAIL) {
    return { allowed: true, maxApps: 9999 };
  }
  if (meta?.suspended) {
    return {
      allowed: false,
      reason: 'Your workspace write access is paused by the administrator.',
      maxApps: 0,
    };
  }
  if (!meta && !state.config.allowNewUsers) {
    return {
      allowed: false,
      reason: 'New user registrations are currently paused by the administrator.',
      maxApps: 0,
    };
  }
  const maxApps =
    typeof meta?.maxAppsOverride === 'number' && meta.maxAppsOverride > 0
      ? meta.maxAppsOverride
      : state.config.defaultUserMaxApps || 50;
  return { allowed: true, maxApps };
}

export async function listUserSessionsAsync(uid: string): Promise<SessionState[]> {
  if (!uid) return [];
  if (shouldDeviceServeReads()) {
    await hydrateUserFromLiveDevice(uid);
  }
  let inner = getUserSessionsMap().get(uid);
  if (!inner || inner.size === 0) {
    const upstream = await fetchUpstreamBridgeUserBundle(uid);
    if (upstream && Array.isArray(upstream.sessions) && upstream.sessions.length > 0) {
      await restoreUserBundleFromAdminDevice(upstream);
      inner = getUserSessionsMap().get(uid);
    }
  }
  if (!inner) return [];
  return [...inner.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 30);
}

export async function syncUserSessionsAsync(
  uid: string,
  sessions: SessionState[],
): Promise<SessionState[]> {
  if (!uid) return [];
  const map = getUserSessionsMap();
  let inner = map.get(uid);
  if (!inner) {
    inner = new Map();
    map.set(uid, inner);
  }
  const policy = checkUserWriteAllowed(uid);
  if (policy.allowed) {
    for (const s of sessions.slice(0, 30)) {
      if (!s?.id) continue;
      const cur = inner.get(s.id);
      if (!cur || (s.updatedAt ?? 0) >= cur.updatedAt) {
        inner.set(s.id, s);
        await notifyDeviceMutationAsync({
          type: 'upsert_session',
          uid,
          session: s,
        });
      }
    }
    persistUserSessionsMap();
  }
  return [...inner.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 30);
}

export async function deleteUserSessionAsync(uid: string, sessionId: string): Promise<boolean> {
  const inner = getUserSessionsMap().get(uid);
  const removed = inner ? inner.delete(sessionId) : false;
  if (removed) persistUserSessionsMap();
  await notifyDeviceMutationAsync({
    type: 'delete_session',
    uid,
    sessionId,
  });
  return removed;
}

export function updateAdminStorageConfig(
  patch: Partial<AdminStorageConfig> & { remoteBridgeToken?: string },
): AdminStorageConfig {
  const state = getAdminState();
  const next = { ...state.config };
  if (
    patch.storageMode === 'device_primary' ||
    patch.storageMode === 'dual_sync' ||
    patch.storageMode === 'device_backup_only'
  ) {
    next.storageMode = patch.storageMode;
  }
  if (typeof patch.autoSyncIntervalSec === 'number' && Number.isFinite(patch.autoSyncIntervalSec)) {
    next.autoSyncIntervalSec = Math.max(0, Math.min(3600, Math.round(patch.autoSyncIntervalSec)));
  }
  if (typeof patch.allowNewUsers === 'boolean') {
    next.allowNewUsers = patch.allowNewUsers;
  }
  if (typeof patch.defaultUserMaxApps === 'number' && Number.isFinite(patch.defaultUserMaxApps)) {
    next.defaultUserMaxApps = Math.max(1, Math.min(5000, Math.round(patch.defaultUserMaxApps)));
  }
  if (typeof patch.deviceNodeLabel === 'string') {
    next.deviceNodeLabel = patch.deviceNodeLabel.trim().slice(0, 80) || 'Admin Phone / Computer';
  }
  if (typeof patch.lastDeviceSyncAt === 'number' && Number.isFinite(patch.lastDeviceSyncAt)) {
    next.lastDeviceSyncAt = patch.lastDeviceSyncAt;
  }
  if (patch.remoteBridgeUrl !== undefined) {
    const clean = String(patch.remoteBridgeUrl || '').trim();
    if (!clean) {
      delete next.remoteBridgeUrl;
    } else {
      const check = validatePublicHttpUrl(clean);
      if (!check.ok) throw new Error(check.error?.message || 'Invalid remote bridge URL');
      next.remoteBridgeUrl = clean;
    }
  }
  if (typeof patch.remoteBridgeToken === 'string' && patch.remoteBridgeToken.trim()) {
    next.sealedRemoteBridgeToken = sealSecretString(patch.remoteBridgeToken.trim());
  }
  state.config = next;
  persistAdminState();
  return getPublicAdminStorageConfig();
}

export async function listAllManagedUsersExport(): Promise<{
  config: AdminStorageConfig;
  users: AdminUserBundle[];
  liveStatus: DeviceLiveStatus;
}> {
  const state = getAdminState();
  const allApps = getAllUserAppsSnapshotForAdmin();
  const allActs = getAllUserActivitiesSnapshotForAdmin();
  const sessionsMap = getUserSessionsMap();

  const uidSet = new Set<string>([
    ...Object.keys(state.users),
    ...Object.keys(allApps),
    ...Object.keys(allActs),
    ...sessionsMap.keys(),
  ]);

  const now = Date.now();
  const bundles: AdminUserBundle[] = [];

  for (const uid of uidSet) {
    if (!uid) continue;
    const meta = state.users[uid];
    const apps = allApps[uid] ?? [];
    const activities = allActs[uid] ?? [];
    const customMcps = listCustomMcpServersSync(uid);
    const sessions = [...(sessionsMap.get(uid)?.values() ?? [])].sort((a, b) => b.updatedAt - a.updatedAt);

    const userRec: AdminManagedUserRecord = {
      uid,
      email: meta?.email || (uid === 'local_workspace' ? 'local_workspace@device' : `${uid.slice(0, 10)}@user`),
      displayName: meta?.displayName || (uid === 'local_workspace' ? 'Local Workspace' : 'Cortex User'),
      ...(meta?.photoURL ? { photoURL: meta.photoURL } : {}),
      firstSeenAt: meta?.firstSeenAt ?? now,
      lastSeenAt: meta?.lastSeenAt ?? Math.max(apps[0]?.updatedAt ?? 0, activities[0]?.createdAt ?? 0, now),
      suspended: Boolean(meta?.suspended),
      ...(meta?.maxAppsOverride !== undefined ? { maxAppsOverride: meta.maxAppsOverride } : {}),
      ...(meta?.notes ? { notes: meta.notes } : {}),
      appCount: apps.length,
      activityCount: activities.length,
      customMcpCount: customMcps.length,
      sessionCount: sessions.length,
    };
    bundles.push({
      user: userRec,
      apps,
      activities,
      customMcps,
      sessions,
      exportedAt: now,
    });
  }

  bundles.sort((a, b) => b.user.lastSeenAt - a.user.lastSeenAt);
  return {
    config: getPublicAdminStorageConfig(),
    users: bundles,
    liveStatus: getLiveDeviceStatus(),
  };
}

export function updateManagedUserAdminFields(
  uid: string,
  patch: { suspended?: boolean; maxAppsOverride?: number | null; notes?: string },
): AdminManagedUserRecord {
  const state = getAdminState();
  const now = Date.now();
  const prev = state.users[uid] ?? {
    uid,
    email: `${uid.slice(0, 10)}@user`,
    displayName: 'Cortex User',
    firstSeenAt: now,
    lastSeenAt: now,
  };
  if (prev.email.toLowerCase() === ADMIN_OWNER_EMAIL && patch.suspended) {
    throw new Error('Cannot suspend the primary administrator account.');
  }
  const next: StoredUserMeta = {
    ...prev,
    ...(typeof patch.suspended === 'boolean' ? { suspended: patch.suspended } : {}),
    ...(patch.notes !== undefined ? { notes: String(patch.notes).slice(0, 500) } : {}),
  };
  if (patch.maxAppsOverride === null) {
    delete next.maxAppsOverride;
  } else if (typeof patch.maxAppsOverride === 'number' && Number.isFinite(patch.maxAppsOverride)) {
    next.maxAppsOverride = Math.max(1, Math.min(5000, Math.round(patch.maxAppsOverride)));
  }
  state.users[uid] = next;
  persistAdminState();
  notifyDeviceMutation({
    type: 'upsert_user_meta',
    uid,
    user: next,
  });
  return {
    ...next,
    appCount: getAllUserAppsSnapshotForAdmin()[uid]?.length ?? 0,
    activityCount: getAllUserActivitiesSnapshotForAdmin()[uid]?.length ?? 0,
    customMcpCount: 0,
    sessionCount: getUserSessionsMap().get(uid)?.size ?? 0,
  };
}

export async function restoreUserBundleFromAdminDevice(bundle: AdminUserBundle): Promise<{
  ok: boolean;
  uid: string;
  appsRestored: number;
}> {
  const uid = String(bundle?.user?.uid ?? '').trim();
  if (!uid) throw new Error('User UID is required in bundle.');
  const state = getAdminState();
  const existingMeta = state.users[uid];
  state.users[uid] = {
    uid,
    email: String(bundle.user.email || existingMeta?.email || `${uid.slice(0, 10)}@user`),
    displayName: String(bundle.user.displayName || existingMeta?.displayName || 'Cortex User'),
    ...(bundle.user.photoURL ? { photoURL: bundle.user.photoURL } : {}),
    firstSeenAt: existingMeta?.firstSeenAt ?? (bundle.user.firstSeenAt || Date.now()),
    lastSeenAt: Math.max(existingMeta?.lastSeenAt ?? 0, bundle.user.lastSeenAt || 0) || Date.now(),
    ...(bundle.user.suspended !== undefined ? { suspended: bundle.user.suspended } : {}),
    ...(bundle.user.maxAppsOverride !== undefined ? { maxAppsOverride: bundle.user.maxAppsOverride } : {}),
    ...(bundle.user.notes ? { notes: bundle.user.notes } : {}),
  };
  state.config.lastDeviceSyncAt = Date.now();
  persistAdminState();

  const appsRestored = restoreUserAppsAndActivitiesFromAdmin(
    uid,
    Array.isArray(bundle.apps) ? bundle.apps : [],
    Array.isArray(bundle.activities) ? bundle.activities : [],
  );

  if (Array.isArray(bundle.customMcps) && bundle.customMcps.length > 0) {
    hydrateCustomMcpServersFromDevice(uid, bundle.customMcps);
  }

  if (Array.isArray(bundle.sessions) && bundle.sessions.length > 0) {
    const sessMap = getUserSessionsMap();
    let inner = sessMap.get(uid);
    if (!inner) {
      inner = new Map();
      sessMap.set(uid, inner);
    }
    for (const s of bundle.sessions) {
      if (!s?.id) continue;
      const cur = inner.get(s.id);
      if (!cur || (s.updatedAt ?? 0) >= cur.updatedAt) {
        inner.set(s.id, s);
      }
    }
    persistUserSessionsMap();
  }

  return { ok: true, uid, appsRestored };
}

export async function deleteManagedUserData(uid: string): Promise<boolean> {
  const state = getAdminState();
  const meta = state.users[uid];
  if (meta?.email?.toLowerCase() === ADMIN_OWNER_EMAIL) {
    throw new Error('Cannot delete the primary administrator data.');
  }
  delete state.users[uid];
  persistAdminState();
  clearUserAppsAndActivitiesForAdmin(uid);
  getUserSessionsMap().delete(uid);
  persistUserSessionsMap();
  const customMcps = await listCustomMcpServersAsync(uid).catch(() => []);
  for (const m of customMcps) {
    await deleteCustomMcpServerAsync(uid, m.id).catch(() => {});
  }
  notifyDeviceMutation({ type: 'delete_user', uid });
  return true;
}

export function getEffectiveBridgeConfig(): { url?: string; token?: string; storageMode: string } {
  const cfg = getAdminState().config;
  const envUrl = typeof process !== 'undefined' ? process.env?.CORTEX_DEVICE_BRIDGE_URL?.trim() : undefined;
  const envToken = typeof process !== 'undefined' ? process.env?.CORTEX_DEVICE_BRIDGE_TOKEN?.trim() : undefined;
  const url = envUrl || cfg.remoteBridgeUrl;
  const token =
    envToken ||
    (cfg.sealedRemoteBridgeToken ? unsealSecretString(cfg.sealedRemoteBridgeToken) ?? undefined : undefined);
  return {
    url,
    token,
    storageMode: cfg.storageMode,
  };
}

export function isValidBridgeToken(token: string): boolean {
  if (!token) return false;
  const effective = getEffectiveBridgeConfig().token;
  if (!effective) return false;
  return token.trim() === effective.trim();
}

export function getSingleUserBundleForAdmin(uid: string): AdminUserBundle | null {
  if (!uid) return null;
  const state = getAdminState();
  const allApps = getAllUserAppsSnapshotForAdmin();
  const allActs = getAllUserActivitiesSnapshotForAdmin();
  const sessionsMap = getUserSessionsMap();

  const meta = state.users[uid];
  const apps = allApps[uid] ?? [];
  const activities = allActs[uid] ?? [];
  const customMcps = listCustomMcpServersSync(uid);
  const sessions = [...(sessionsMap.get(uid)?.values() ?? [])].sort((a, b) => b.updatedAt - a.updatedAt);

  const now = Date.now();
  const userRec: AdminManagedUserRecord = {
    uid,
    email: meta?.email || (uid === 'local_workspace' ? 'local_workspace@device' : `${uid.slice(0, 10)}@user`),
    displayName: meta?.displayName || (uid === 'local_workspace' ? 'Local Workspace' : 'Cortex User'),
    ...(meta?.photoURL ? { photoURL: meta.photoURL } : {}),
    firstSeenAt: meta?.firstSeenAt ?? now,
    lastSeenAt: meta?.lastSeenAt ?? Math.max(apps[0]?.updatedAt ?? 0, activities[0]?.createdAt ?? 0, now),
    suspended: Boolean(meta?.suspended),
    ...(meta?.maxAppsOverride !== undefined ? { maxAppsOverride: meta.maxAppsOverride } : {}),
    ...(meta?.notes ? { notes: meta.notes } : {}),
    appCount: apps.length,
    activityCount: activities.length,
    customMcpCount: customMcps.length,
    sessionCount: sessions.length,
  };

  return {
    user: userRec,
    apps,
    activities,
    customMcps,
    sessions,
    exportedAt: now,
  };
}

export async function fetchUpstreamBridgeUserBundle(uid: string): Promise<AdminUserBundle | null> {
  const { url, token } = getEffectiveBridgeConfig();
  if (!url || !token) return null;
  try {
    const cleanUrl = url.replace(/\/+$/, '');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4500);
    const res = await fetch(`${cleanUrl}/api/admin/storage/remote-bridge/user-bundle?uid=${encodeURIComponent(uid)}`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (!res.ok) return null;
    const data = (await res.json()) as { bundle?: AdminUserBundle };
    return data.bundle ?? null;
  } catch {
    return null;
  }
}

export async function forwardMutationToUpstreamBridge(mutation: DeviceBackendMutation): Promise<boolean> {
  const { url, token } = getEffectiveBridgeConfig();
  if (!url || !token) return false;
  try {
    const cleanUrl = url.replace(/\/+$/, '');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(`${cleanUrl}/api/admin/storage/remote-bridge/mutation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ mutation }),
      signal: controller.signal,
    });
    clearTimeout(timeout);
    return res.ok;
  } catch {
    return false;
  }
}

export function getAdminBridgeConfigInternal(): { url?: string; token?: string; storageMode: string } {
  return getEffectiveBridgeConfig();
}
