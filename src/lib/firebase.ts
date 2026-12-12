import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import type {
  AccountApp,
  McpActivity,
  McpTokenMeta,
  MemoryEntry,
  SessionState,
} from '../../shared/types.ts';

export const OperationType = {
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write',
} as const;

export type OperationTypeValue = (typeof OperationType)[keyof typeof OperationType];

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationTypeValue;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
  };
}

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = firebaseConfig.firestoreDatabaseId
  ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
  : getFirestore(app);

const QUOTA_SESSION_KEY = 'cortex_fs_quota_exhausted_day_v1';

export const FIRESTORE_UPGRADE_URL = `https://console.firebase.google.com/project/${firebaseConfig.projectId}/firestore/databases/${encodeURIComponent(firebaseConfig.firestoreDatabaseId || '(default)')}/data?openUpgradeDialog=true`;

function currentPacificDayKey(): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

let quotaExhaustedFlag = (() => {
  try {
    return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(QUOTA_SESSION_KEY) === currentPacificDayKey();
  } catch {
    return false;
  }
})();

const quotaListeners = new Set<(exhausted: boolean) => void>();
const syncedProfileUids = new Set<string>();
const savedSessionSigCache = new Map<string, string>();

export function isFirestoreQuotaError(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return (
    code === 'resource-exhausted' ||
    /resource-exhausted|quota limit exceeded|quota exceeded/i.test(msg)
  );
}

export function isFirestoreQuotaExhausted(): boolean {
  return quotaExhaustedFlag;
}

export function markFirestoreQuotaExhausted(): void {
  if (!quotaExhaustedFlag) {
    quotaExhaustedFlag = true;
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(QUOTA_SESSION_KEY, currentPacificDayKey());
      }
    } catch {
      // Ignore storage failures
    }
    for (const cb of quotaListeners) {
      cb(true);
    }
  }
}

export function clearFirestoreQuotaExhausted(): void {
  quotaExhaustedFlag = false;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(QUOTA_SESSION_KEY);
    }
  } catch {
    // Ignore storage failures
  }
  for (const cb of quotaListeners) {
    cb(false);
  }
}

export function subscribeFirestoreQuotaExhausted(cb: (exhausted: boolean) => void): () => void {
  quotaListeners.add(cb);
  return () => {
    quotaListeners.delete(cb);
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationTypeValue,
  path: string | null,
): never {
  if (isFirestoreQuotaError(error)) {
    markFirestoreQuotaExhausted();
  }
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
    },
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection(): Promise<void> {
  try {
    await getDocFromServer(doc(db, 'users', '__probe__'));
  } catch (err) {
    if (isFirestoreQuotaError(err)) {
      markFirestoreQuotaExhausted();
    } else if (err instanceof Error && err.message.includes('the client is offline')) {
      console.error('Firestore connection failed: client appears offline.', err.message);
    }
  }
}

void testConnection();

export async function googleSignIn(): Promise<User> {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  const cred = await signInWithPopup(auth, provider);
  try {
    await upsertUserProfile(cred.user);
  } catch (err) {
    if (!isFirestoreQuotaError(err)) {
      throw err;
    }
  }
  return cred.user;
}

export async function logout(): Promise<void> {
  await signOut(auth);
}

export function onAuthChanged(callback: (user: User | null) => void): () => void {
  return onAuthStateChanged(auth, callback);
}

export async function getCurrentIdToken(): Promise<string | null> {
  if (!auth.currentUser) return null;
  return auth.currentUser.getIdToken();
}

export function getCurrentRefreshToken(): string | undefined {
  return auth.currentUser?.refreshToken || undefined;
}

function toMillis(ts: unknown): number {
  if (ts instanceof Timestamp) return ts.toMillis();
  if (typeof ts === 'number') return ts;
  return Date.now();
}

function sanitizeDocId(raw: string): string {
  const clean = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return clean || `doc_${Date.now()}`;
}

function stripUndefined<T>(val: T): T {
  if (val === null || val === undefined) return val;
  if (Array.isArray(val)) {
    return val.map((item) => stripUndefined(item)) as unknown as T;
  }
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefined(v);
      }
    }
    return out as T;
  }
  return val;
}

export async function upsertUserProfile(user: User): Promise<void> {
  if (quotaExhaustedFlag || syncedProfileUids.has(user.uid)) return;
  const path = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  const nextEmail = user.email || 'unknown@example.com';
  const nextDisplayName = user.displayName || user.email?.split('@')[0] || 'Cortex User';
  const nextPhoto = user.photoURL || undefined;
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid: user.uid,
        email: nextEmail,
        displayName: nextDisplayName,
        ...(nextPhoto ? { photoURL: nextPhoto } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const data = snap.data() as Record<string, unknown>;
      const unchanged =
        data.email === nextEmail &&
        data.displayName === nextDisplayName &&
        (data.photoURL ?? undefined) === nextPhoto;
      if (!unchanged) {
        await updateDoc(ref, {
          email: nextEmail,
          displayName: nextDisplayName,
          ...(nextPhoto ? { photoURL: nextPhoto } : {}),
          updatedAt: serverTimestamp(),
        });
      }
    }
    syncedProfileUids.add(user.uid);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

function mapDocToAccountApp(id: string, data: Record<string, unknown>, fallbackUid: string): AccountApp {
  return {
    id: String(data.id ?? id),
    ownerId: String(data.ownerId ?? fallbackUid),
    name: String(data.name ?? 'Untitled App'),
    description: String(data.description ?? ''),
    entryFile: String(data.entryFile ?? 'index.html'),
    source: (data.source as AccountApp['source']) || 'cortex',
    files: (data.files as AccountApp['files']) ?? {},
    createdAt: toMillis(data.createdAt),
    updatedAt: toMillis(data.updatedAt),
  };
}

export async function saveAccountAppToFirestore(uid: string, appRecord: AccountApp): Promise<void> {
  if (quotaExhaustedFlag) return;
  const cleanId = sanitizeDocId(appRecord.id);
  const path = `users/${uid}/apps/${cleanId}`;
  const ref = doc(db, 'users', uid, 'apps', cleanId);
  const boundedFiles: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(appRecord.files ?? {}).slice(0, 50)) {
    boundedFiles[k] = stripUndefined(v);
  }
  const nextName = (appRecord.name || 'Untitled App').slice(0, 120);
  const nextDescription = (appRecord.description || '').slice(0, 600);
  const nextEntry = (appRecord.entryFile || 'index.html').slice(0, 128);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        id: cleanId,
        ownerId: uid,
        name: nextName,
        description: nextDescription,
        entryFile: nextEntry,
        source: appRecord.source,
        files: boundedFiles,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const existing = snap.data() as Record<string, unknown>;
      const unchanged =
        existing.name === nextName &&
        existing.description === nextDescription &&
        existing.entryFile === nextEntry &&
        existing.source === appRecord.source &&
        JSON.stringify(existing.files ?? {}) === JSON.stringify(boundedFiles);
      if (unchanged) return;
      await updateDoc(ref, {
        name: nextName,
        description: nextDescription,
        entryFile: nextEntry,
        source: appRecord.source,
        files: boundedFiles,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function listAccountAppsFromFirestore(uid: string): Promise<AccountApp[]> {
  const path = `users/${uid}/apps`;
  try {
    const q = query(
      collection(db, 'users', uid, 'apps'),
      where('ownerId', '==', uid),
      limit(50),
    );
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => mapDocToAccountApp(d.id, d.data() as Record<string, unknown>, uid))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export function subscribeToAccountApps(
  uid: string,
  onData: (apps: AccountApp[]) => void,
  onError?: (err: Error) => void,
): () => void {
  const path = `users/${uid}/apps`;
  const q = query(
    collection(db, 'users', uid, 'apps'),
    where('ownerId', '==', uid),
    limit(50),
  );
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs
        .map((d) => mapDocToAccountApp(d.id, d.data() as Record<string, unknown>, uid))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      onData(list);
    },
    (err) => {
      if (onError) {
        onError(new Error(`${path}: ${err.message}`));
      }
    },
  );
}

export async function deleteAccountAppFromFirestore(uid: string, appId: string): Promise<void> {
  if (quotaExhaustedFlag) return;
  const cleanId = sanitizeDocId(appId);
  const path = `users/${uid}/apps/${cleanId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'apps', cleanId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

function mapDocToMcpActivity(id: string, data: Record<string, unknown>, fallbackUid: string): McpActivity {
  return {
    id: String(data.id ?? id),
    ownerId: String(data.ownerId ?? fallbackUid),
    toolName: String(data.toolName ?? 'unknown'),
    clientName: String(data.clientName ?? 'External MCP AI'),
    status: data.status === 'error' ? 'error' : 'success',
    summary: String(data.summary ?? ''),
    ...(data.appId ? { appId: String(data.appId) } : {}),
    ...(data.appName ? { appName: String(data.appName) } : {}),
    ...(data.detail ? { detail: String(data.detail) } : {}),
    createdAt: toMillis(data.createdAt),
    updatedAt: toMillis(data.updatedAt),
  };
}

export function subscribeToMcpActivities(
  uid: string,
  onData: (activities: McpActivity[]) => void,
  onError?: (err: Error) => void,
): () => void {
  const path = `users/${uid}/mcpActivities`;
  const q = query(
    collection(db, 'users', uid, 'mcpActivities'),
    where('ownerId', '==', uid),
    limit(60),
  );
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs
        .map((d) => mapDocToMcpActivity(d.id, d.data() as Record<string, unknown>, uid))
        .sort((a, b) => b.createdAt - a.createdAt);
      onData(list);
    },
    (err) => {
      if (onError) {
        onError(new Error(`${path}: ${err.message}`));
      }
    },
  );
}

export async function listMcpActivitiesFromFirestore(uid: string): Promise<McpActivity[]> {
  const path = `users/${uid}/mcpActivities`;
  try {
    const q = query(
      collection(db, 'users', uid, 'mcpActivities'),
      where('ownerId', '==', uid),
      limit(60),
    );
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => mapDocToMcpActivity(d.id, d.data() as Record<string, unknown>, uid))
      .sort((a, b) => b.createdAt - a.createdAt);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function saveMcpTokenMetaToFirestore(uid: string, meta: McpTokenMeta): Promise<void> {
  if (quotaExhaustedFlag) return;
  const cleanId = sanitizeDocId(meta.id);
  const path = `users/${uid}/mcpTokens/${cleanId}`;
  try {
    await setDoc(doc(db, 'users', uid, 'mcpTokens', cleanId), {
      id: cleanId,
      ownerId: uid,
      label: meta.label.slice(0, 80),
      prefix: meta.prefix.slice(0, 32),
      tokenHash: meta.tokenHash.slice(0, 128),
      clientTarget: meta.clientTarget,
      revoked: Boolean(meta.revoked),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function listMcpTokenMetasFromFirestore(uid: string): Promise<McpTokenMeta[]> {
  const path = `users/${uid}/mcpTokens`;
  try {
    const q = query(
      collection(db, 'users', uid, 'mcpTokens'),
      where('ownerId', '==', uid),
      limit(50),
    );
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => {
        const data = d.data();
        return {
          id: String(data.id ?? d.id),
          ownerId: String(data.ownerId ?? uid),
          label: String(data.label ?? 'MCP Token'),
          prefix: String(data.prefix ?? 'ctx_mcp_...'),
          tokenHash: String(data.tokenHash ?? ''),
          clientTarget: (data.clientTarget as McpTokenMeta['clientTarget']) || 'universal',
          revoked: Boolean(data.revoked),
          createdAt: toMillis(data.createdAt),
          updatedAt: toMillis(data.updatedAt),
        };
      })
      .sort((a, b) => b.createdAt - a.createdAt);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function revokeMcpTokenMetaInFirestore(uid: string, tokenId: string): Promise<void> {
  if (quotaExhaustedFlag) return;
  const cleanId = sanitizeDocId(tokenId);
  const path = `users/${uid}/mcpTokens/${cleanId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'mcpTokens', cleanId), {
      revoked: true,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function saveCloudMemoryToFirestore(uid: string, entry: MemoryEntry): Promise<void> {
  if (quotaExhaustedFlag) return;
  const cleanId = sanitizeDocId(`mem_${entry.key}`);
  const path = `users/${uid}/memories/${cleanId}`;
  const ref = doc(db, 'users', uid, 'memories', cleanId);
  const nextVal = entry.value.slice(0, 4000);
  const nextPinned = entry.pinned !== false;
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        id: cleanId,
        ownerId: uid,
        key: entry.key.slice(0, 128),
        value: nextVal,
        pinned: nextPinned,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const data = snap.data() as Record<string, unknown>;
      if (data.value === nextVal && Boolean(data.pinned) === nextPinned) return;
      await updateDoc(ref, {
        value: nextVal,
        pinned: nextPinned,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function listCloudMemoriesFromFirestore(uid: string): Promise<Record<string, MemoryEntry>> {
  const path = `users/${uid}/memories`;
  try {
    const q = query(
      collection(db, 'users', uid, 'memories'),
      where('ownerId', '==', uid),
      limit(100),
    );
    const snap = await getDocs(q);
    const out: Record<string, MemoryEntry> = {};
    for (const d of snap.docs) {
      const data = d.data();
      const key = String(data.key ?? '');
      if (!key || key.startsWith('__oauth_')) continue;
      out[key] = {
        key,
        value: String(data.value ?? ''),
        scope: 'global',
        pinned: data.pinned !== false,
        updatedAt: toMillis(data.updatedAt),
      };
    }
    return out;
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function deleteCloudMemoryFromFirestore(uid: string, key: string): Promise<void> {
  if (quotaExhaustedFlag) return;
  const cleanId = sanitizeDocId(`mem_${key}`);
  const path = `users/${uid}/memories/${cleanId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'memories', cleanId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function saveSessionToFirestore(uid: string, session: SessionState): Promise<void> {
  if (quotaExhaustedFlag) return;
  const cleanId = sanitizeDocId(session.id);
  const path = `users/${uid}/sessions/${cleanId}`;
  const ref = doc(db, 'users', uid, 'sessions', cleanId);

  const boundedMessages = (session.messages ?? []).slice(-80).map((m) =>
    stripUndefined({
      id: m.id,
      role: m.role,
      content: (m.content || '').slice(0, 16000),
      ...(m.thinking ? { thinking: m.thinking.slice(0, 8000) } : {}),
      ...(Array.isArray(m.toolCalls) ? { toolCalls: m.toolCalls.slice(0, 20) } : {}),
      createdAt: m.createdAt,
      turnNumber: m.turnNumber,
      presetId: m.presetId,
      ...(m.model ? { model: m.model } : {}),
      ...(m.durationMs !== undefined ? { durationMs: m.durationMs } : {}),
    }),
  );

  const boundedTrajectory = (session.trajectory ?? []).slice(-120).map((ev) =>
    stripUndefined({
      id: ev.id,
      timestamp: ev.timestamp,
      turn: ev.turn,
      step: ev.step,
      kind: ev.kind,
      label: ev.label,
      ...(ev.detail ? { detail: ev.detail.slice(0, 1000) } : {}),
      ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
    }),
  );

  const boundedFiles: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(session.files ?? {}).slice(0, 50)) {
    boundedFiles[k] = stripUndefined(v);
  }

  const boundedDisabledTools = (session.disabledTools ?? [])
    .slice(0, 50)
    .map((t) => String(t));

  const title = (session.title || 'New chat').trim().slice(0, 120) || 'New chat';
  const presetId =
    session.presetId === 'ptc' || session.presetId === 'minimal' || session.presetId === 'cordis'
      ? session.presetId
      : 'standard';
  const permissionPreset =
    session.permissionPreset === 'ask-writes' || session.permissionPreset === 'read-only'
      ? session.permissionPreset
      : 'auto';
  const model = (session.model || 'gemini-2.5-flash').slice(0, 80);

  const payloadSig = JSON.stringify({
    title,
    presetId,
    permissionPreset,
    model,
    mLen: boundedMessages.length,
    mLast: boundedMessages.at(-1)?.id || '',
    mLastLen: boundedMessages.at(-1)?.content?.length || 0,
    tLen: boundedTrajectory.length,
    fKeys: Object.keys(boundedFiles),
    dTools: boundedDisabledTools,
  });

  if (savedSessionSigCache.get(`${uid}::${cleanId}`) === payloadSig) {
    return;
  }

  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        id: cleanId,
        ownerId: uid,
        title,
        presetId,
        permissionPreset,
        model,
        messages: boundedMessages,
        trajectory: boundedTrajectory,
        files: boundedFiles,
        disabledTools: boundedDisabledTools,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        title,
        presetId,
        permissionPreset,
        model,
        messages: boundedMessages,
        trajectory: boundedTrajectory,
        files: boundedFiles,
        disabledTools: boundedDisabledTools,
        updatedAt: serverTimestamp(),
      });
    }
    savedSessionSigCache.set(`${uid}::${cleanId}`, payloadSig);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function listSessionsFromFirestore(uid: string): Promise<SessionState[]> {
  const path = `users/${uid}/sessions`;
  try {
    const q = query(
      collection(db, 'users', uid, 'sessions'),
      where('ownerId', '==', uid),
      limit(25),
    );
    const snap = await getDocs(q);
    return snap.docs
      .map((d): SessionState => {
        const data = d.data();
        return {
          id: String(data.id ?? d.id),
          title: String(data.title ?? 'New chat'),
          presetId: (data.presetId as SessionState['presetId']) || 'standard',
          permissionPreset: (data.permissionPreset as SessionState['permissionPreset']) || 'auto',
          model: String(data.model ?? 'gemini-2.5-flash'),
          createdAt: toMillis(data.createdAt),
          updatedAt: toMillis(data.updatedAt),
          messages: Array.isArray(data.messages) ? (data.messages as SessionState['messages']) : [],
          files: (data.files as SessionState['files']) ?? {},
          checkpoints: [],
          todos: [],
          plan: {
            active: false,
            title: '',
            summary: '',
            steps: [],
            approved: false,
            updatedAt: toMillis(data.updatedAt),
          },
          memory: {},
          customPlugins: [],
          plugins: [],
          trajectory: Array.isArray(data.trajectory)
            ? (data.trajectory as SessionState['trajectory'])
            : [],
          lastPromptAssembly: null,
          disabledTools: Array.isArray(data.disabledTools)
            ? (data.disabledTools as string[])
            : [],
        };
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function deleteSessionFromFirestore(uid: string, sessionId: string): Promise<void> {
  if (quotaExhaustedFlag) return;
  const cleanId = sanitizeDocId(sessionId);
  const path = `users/${uid}/sessions/${cleanId}`;
  try {
    savedSessionSigCache.delete(`${uid}::${cleanId}`);
    await deleteDoc(doc(db, 'users', uid, 'sessions', cleanId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}
