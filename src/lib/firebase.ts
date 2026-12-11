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
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import type { AccountApp, McpTokenMeta, MemoryEntry } from '../../shared/types.ts';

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

export function handleFirestoreError(
  error: unknown,
  operationType: OperationTypeValue,
  path: string | null,
): never {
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
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection(): Promise<void> {
  try {
    await getDocFromServer(doc(db, 'users', '__probe__'));
  } catch (err) {
    if (err instanceof Error && err.message.includes('the client is offline')) {
      console.error('Firestore connection failed: client appears offline.', err.message);
    }
  }
}

void testConnection();

export async function googleSignIn(): Promise<User> {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  const cred = await signInWithPopup(auth, provider);
  await upsertUserProfile(cred.user);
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

function toMillis(ts: unknown): number {
  if (ts instanceof Timestamp) return ts.toMillis();
  if (typeof ts === 'number') return ts;
  return Date.now();
}

function sanitizeDocId(raw: string): string {
  const clean = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return clean || `doc_${Date.now()}`;
}

export async function upsertUserProfile(user: User): Promise<void> {
  const path = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid: user.uid,
        email: user.email || 'unknown@example.com',
        displayName: user.displayName || user.email?.split('@')[0] || 'Cortex User',
        ...(user.photoURL ? { photoURL: user.photoURL } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        email: user.email || 'unknown@example.com',
        displayName: user.displayName || user.email?.split('@')[0] || 'Cortex User',
        ...(user.photoURL ? { photoURL: user.photoURL } : {}),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function saveAccountAppToFirestore(uid: string, appRecord: AccountApp): Promise<void> {
  const cleanId = sanitizeDocId(appRecord.id);
  const path = `users/${uid}/apps/${cleanId}`;
  const ref = doc(db, 'users', uid, 'apps', cleanId);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        id: cleanId,
        ownerId: uid,
        name: appRecord.name.slice(0, 120),
        description: appRecord.description.slice(0, 600),
        entryFile: appRecord.entryFile.slice(0, 128),
        source: appRecord.source,
        files: appRecord.files,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        name: appRecord.name.slice(0, 120),
        description: appRecord.description.slice(0, 600),
        entryFile: appRecord.entryFile.slice(0, 128),
        source: appRecord.source,
        files: appRecord.files,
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
    const q = query(collection(db, 'users', uid, 'apps'), orderBy('updatedAt', 'desc'));
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        id: String(data.id ?? d.id),
        ownerId: String(data.ownerId ?? uid),
        name: String(data.name ?? 'Untitled App'),
        description: String(data.description ?? ''),
        entryFile: String(data.entryFile ?? 'index.html'),
        source: (data.source as AccountApp['source']) || 'cortex',
        files: (data.files as AccountApp['files']) ?? {},
        createdAt: toMillis(data.createdAt),
        updatedAt: toMillis(data.updatedAt),
      };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function deleteAccountAppFromFirestore(uid: string, appId: string): Promise<void> {
  const cleanId = sanitizeDocId(appId);
  const path = `users/${uid}/apps/${cleanId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'apps', cleanId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function saveMcpTokenMetaToFirestore(uid: string, meta: McpTokenMeta): Promise<void> {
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
    const q = query(collection(db, 'users', uid, 'mcpTokens'), orderBy('createdAt', 'desc'));
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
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
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function revokeMcpTokenMetaInFirestore(uid: string, tokenId: string): Promise<void> {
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
  const cleanId = sanitizeDocId(`mem_${entry.key}`);
  const path = `users/${uid}/memories/${cleanId}`;
  const ref = doc(db, 'users', uid, 'memories', cleanId);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        id: cleanId,
        ownerId: uid,
        key: entry.key.slice(0, 128),
        value: entry.value.slice(0, 4000),
        pinned: entry.pinned !== false,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        value: entry.value.slice(0, 4000),
        pinned: entry.pinned !== false,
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
    const snap = await getDocs(collection(db, 'users', uid, 'memories'));
    const out: Record<string, MemoryEntry> = {};
    for (const d of snap.docs) {
      const data = d.data();
      const key = String(data.key ?? '');
      if (!key) continue;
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
  const cleanId = sanitizeDocId(`mem_${key}`);
  const path = `users/${uid}/memories/${cleanId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'memories', cleanId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}
