import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountApp, McpActivity } from '../../shared/types.ts';

interface FirebaseAppletConfig {
  projectId?: string;
  apiKey?: string;
  firestoreDatabaseId?: string;
}

interface GlobalBridgeState {
  config?: FirebaseAppletConfig;
  idTokenCache?: Map<string, { idToken: string; expiresAt: number }>;
  refreshTokenCache?: Map<string, string>;
  restQuotaCooldownUntil?: number;
}

const g = globalThis as unknown as { __cortexFirestoreBridge?: GlobalBridgeState };
if (!g.__cortexFirestoreBridge) {
  g.__cortexFirestoreBridge = {};
}
const bridge = g.__cortexFirestoreBridge;

function isRestQuotaCooldownActive(): boolean {
  return Boolean(bridge.restQuotaCooldownUntil && Date.now() < bridge.restQuotaCooldownUntil);
}

async function handleRestWriteQuotaCheck(res: Response): Promise<boolean> {
  if (res.ok) return true;
  if (res.status === 429) {
    bridge.restQuotaCooldownUntil = Date.now() + 5 * 60 * 1000;
    return false;
  }
  try {
    const bodyText = await res.clone().text();
    if (/RESOURCE_EXHAUSTED|quota limit exceeded|quota exceeded/i.test(bodyText)) {
      bridge.restQuotaCooldownUntil = Date.now() + 5 * 60 * 1000;
    }
  } catch {
    // ignore read failure
  }
  return false;
}

function getFirebaseConfig(): FirebaseAppletConfig {
  if (bridge.config?.projectId && bridge.config?.apiKey) return bridge.config;
  let fileConfig: FirebaseAppletConfig = {};
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      fileConfig = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as FirebaseAppletConfig;
    }
  } catch {
    // Fall back to deployment environment configuration.
  }
  bridge.config = {
    projectId: fileConfig.projectId || process.env['FIREBASE_PROJECT_ID']?.trim(),
    apiKey: fileConfig.apiKey || process.env['FIREBASE_API_KEY']?.trim(),
    firestoreDatabaseId:
      fileConfig.firestoreDatabaseId || process.env['FIRESTORE_DATABASE_ID']?.trim(),
  };
  return bridge.config;
}

function getIdTokenCache(): Map<string, { idToken: string; expiresAt: number }> {
  if (!bridge.idTokenCache) bridge.idTokenCache = new Map();
  return bridge.idTokenCache;
}

function getRefreshTokenCache(): Map<string, string> {
  if (!bridge.refreshTokenCache) bridge.refreshTokenCache = new Map();
  return bridge.refreshTokenCache;
}

export function rememberUserFirebaseTokens(
  uid: string,
  opts: { idToken?: string; refreshToken?: string },
): void {
  if (!uid) return;
  if (opts.idToken) {
    getIdTokenCache().set(uid, {
      idToken: opts.idToken,
      expiresAt: Date.now() + 45 * 60 * 1000,
    });
  }
  if (opts.refreshToken) {
    getRefreshTokenCache().set(uid, opts.refreshToken);
  }
}

function deriveSealKey(signingSecret: Buffer): Buffer {
  return createHash('sha256')
    .update(Buffer.concat([signingSecret, Buffer.from(':fb_bridge_v1', 'utf8')]))
    .digest();
}

export function sealFirebaseRefreshToken(refreshToken: string, signingSecret: Buffer): string | undefined {
  const clean = refreshToken.trim();
  if (!clean) return undefined;
  const key = deriveSealKey(signingSecret);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64url');
}

export function unsealFirebaseRefreshToken(sealed: string | undefined, signingSecret: Buffer): string | undefined {
  if (!sealed) return undefined;
  try {
    const buf = Buffer.from(sealed, 'base64url');
    if (buf.length <= 28) return undefined;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ciphertext = buf.subarray(28);
    const key = deriveSealKey(signingSecret);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return plain || undefined;
  } catch {
    return undefined;
  }
}

export async function resolveFirebaseIdTokenForUid(
  uid: string,
  explicitRefreshToken?: string,
): Promise<string | null> {
  const cached = getIdTokenCache().get(uid);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.idToken;
  }

  const refreshToken = explicitRefreshToken || getRefreshTokenCache().get(uid);
  const cfg = getFirebaseConfig();
  if (!refreshToken || !cfg.apiKey) return null;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(
      `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(cfg.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
        }),
        signal: controller.signal,
      },
    );
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      id_token?: string;
      expires_in?: string;
      user_id?: string;
      refresh_token?: string;
    };
    if (!data.id_token || (data.user_id && data.user_id !== uid)) return null;
    const ttlMs = Math.max(60, Number(data.expires_in || 3600) - 300) * 1000;
    getIdTokenCache().set(uid, {
      idToken: data.id_token,
      expiresAt: Date.now() + ttlMs,
    });
    if (data.refresh_token) {
      getRefreshTokenCache().set(uid, data.refresh_token);
    }
    return data.id_token;
  } catch {
    return null;
  }
}

type FirestoreValue =
  | { stringValue: string }
  | { integerValue: string }
  | { doubleValue: number }
  | { booleanValue: boolean }
  | { nullValue: null }
  | { timestampValue: string }
  | { arrayValue: { values?: FirestoreValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreValue> } };

function toFirestoreValue(val: unknown): FirestoreValue {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'string') return { stringValue: val };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return { doubleValue: 0 };
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map((item) => toFirestoreValue(item)) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, FirestoreValue> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) fields[k] = toFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function fromFirestoreValue(val: FirestoreValue | undefined): unknown {
  if (!val) return undefined;
  if ('stringValue' in val) return val.stringValue;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('nullValue' in val) return null;
  if ('timestampValue' in val) {
    const ms = Date.parse(val.timestampValue);
    return Number.isNaN(ms) ? Date.now() : ms;
  }
  if ('arrayValue' in val) {
    return (val.arrayValue.values ?? []).map((item) => fromFirestoreValue(item));
  }
  if ('mapValue' in val) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val.mapValue.fields ?? {})) {
      out[k] = fromFirestoreValue(v);
    }
    return out;
  }
  return undefined;
}

function getFirestoreBasePaths(): { projectId: string; dbId: string; docsRoot: string } | null {
  const cfg = getFirebaseConfig();
  if (!cfg.projectId) return null;
  const dbId = cfg.firestoreDatabaseId || '(default)';
  const docsRoot = `projects/${cfg.projectId}/databases/${dbId}/documents`;
  return { projectId: cfg.projectId, dbId, docsRoot };
}

function sanitizeDocId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120) || `doc_${Date.now()}`;
}

export async function saveAccountAppToFirestoreRest(
  uid: string,
  app: AccountApp,
  idToken: string,
): Promise<boolean> {
  if (isRestQuotaCooldownActive()) return false;
  const base = getFirestoreBasePaths();
  if (!base || !idToken) return false;
  const cleanId = sanitizeDocId(app.id);
  const docName = `${base.docsRoot}/users/${uid}/apps/${cleanId}`;
  const docUrl = `https://firestore.googleapis.com/v1/${docName}`;
  const commitUrl = `https://firestore.googleapis.com/v1/${base.docsRoot}:commit`;

  try {
    const existingRes = await fetch(docUrl, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    const exists = existingRes.ok;
    const existingDoc = exists
      ? ((await existingRes.json()) as { fields?: Record<string, FirestoreValue> })
      : null;

    // Limit files to 50 entries per firestore.rules
    const boundedFiles: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(app.files ?? {}).slice(0, 50)) {
      boundedFiles[k] = v;
    }

    const nextName = (app.name || 'Untitled App').slice(0, 120);
    const nextDesc = (app.description || '').slice(0, 600);
    const nextEntry = (app.entryFile || 'index.html').slice(0, 128);
    const nextSource = app.source === 'cortex' || app.source === 'manual' ? app.source : 'mcp';

    if (exists && existingDoc?.fields) {
      const f = existingDoc.fields;
      const unchanged =
        fromFirestoreValue(f.name) === nextName &&
        fromFirestoreValue(f.description) === nextDesc &&
        fromFirestoreValue(f.entryFile) === nextEntry &&
        fromFirestoreValue(f.source) === nextSource &&
        JSON.stringify(fromFirestoreValue(f.files) ?? {}) === JSON.stringify(boundedFiles);
      if (unchanged) return true;
    }

    const fields: Record<string, FirestoreValue> = {
      id: { stringValue: cleanId },
      ownerId: { stringValue: uid },
      name: { stringValue: nextName },
      description: { stringValue: nextDesc },
      entryFile: { stringValue: nextEntry },
      source: { stringValue: nextSource },
      files: toFirestoreValue(boundedFiles),
    };

    const updateTransforms: Array<{ fieldPath: string; setToServerValue: 'REQUEST_TIME' }> = [
      { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
    ];

    if (exists && existingDoc?.fields?.createdAt) {
      fields.createdAt = existingDoc.fields.createdAt;
    } else {
      updateTransforms.push({ fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' });
    }

    const writeRes = await fetch(commitUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        writes: [
          {
            ...(exists ? { currentDocument: { exists: true } } : { currentDocument: { exists: false } }),
            update: {
              name: docName,
              fields,
            },
            updateTransforms,
          },
        ],
      }),
    });
    return await handleRestWriteQuotaCheck(writeRes);
  } catch {
    return false;
  }
}

export async function listAccountAppsFromFirestoreRest(
  uid: string,
  idToken: string,
): Promise<AccountApp[]> {
  const base = getFirestoreBasePaths();
  if (!base || !idToken) return [];
  const queryUrl = `https://firestore.googleapis.com/v1/${base.docsRoot}/users/${uid}:runQuery`;

  try {
    const res = await fetch(queryUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'apps' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'ownerId' },
              op: 'EQUAL',
              value: { stringValue: uid },
            },
          },
          limit: 50,
        },
      }),
    });
    if (!res.ok) return [];
    const rows = (await res.json()) as Array<{
      document?: { name: string; fields?: Record<string, FirestoreValue> };
    }>;
    const apps: AccountApp[] = [];
    for (const row of rows) {
      const f = row.document?.fields;
      if (!f) continue;
      const obj: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(f)) {
        obj[k] = fromFirestoreValue(v);
      }
      if (!obj.id) continue;
      apps.push({
        id: String(obj.id),
        ownerId: String(obj.ownerId || uid),
        name: String(obj.name || 'Untitled App'),
        description: String(obj.description || ''),
        entryFile: String(obj.entryFile || 'index.html'),
        source: (obj.source as AccountApp['source']) || 'mcp',
        files: (obj.files as AccountApp['files']) || {},
        createdAt: Number(obj.createdAt || Date.now()),
        updatedAt: Number(obj.updatedAt || Date.now()),
      });
    }
    return apps.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

export async function saveMcpActivityToFirestoreRest(
  uid: string,
  activity: McpActivity,
  idToken: string,
): Promise<boolean> {
  if (isRestQuotaCooldownActive()) return false;
  const base = getFirestoreBasePaths();
  if (!base || !idToken) return false;
  const cleanId = sanitizeDocId(activity.id);
  const docName = `${base.docsRoot}/users/${uid}/mcpActivities/${cleanId}`;
  const commitUrl = `https://firestore.googleapis.com/v1/${base.docsRoot}:commit`;

  const fields: Record<string, FirestoreValue> = {
    id: { stringValue: cleanId },
    ownerId: { stringValue: uid },
    toolName: { stringValue: activity.toolName.slice(0, 80) },
    clientName: { stringValue: activity.clientName.slice(0, 80) },
    status: { stringValue: activity.status === 'error' ? 'error' : 'success' },
    summary: { stringValue: activity.summary.slice(0, 400) },
  };
  if (activity.appId) fields.appId = { stringValue: activity.appId.slice(0, 128) };
  if (activity.appName) fields.appName = { stringValue: activity.appName.slice(0, 120) };
  if (activity.detail) fields.detail = { stringValue: activity.detail.slice(0, 2000) };

  try {
    const res = await fetch(commitUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        writes: [
          {
            currentDocument: { exists: false },
            update: {
              name: docName,
              fields,
            },
            updateTransforms: [
              { fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
              { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
            ],
          },
        ],
      }),
    });
    return await handleRestWriteQuotaCheck(res);
  } catch {
    return false;
  }
}

export async function listMcpActivitiesFromFirestoreRest(
  uid: string,
  idToken: string,
): Promise<McpActivity[]> {
  const base = getFirestoreBasePaths();
  if (!base || !idToken) return [];
  const queryUrl = `https://firestore.googleapis.com/v1/${base.docsRoot}/users/${uid}:runQuery`;

  try {
    const res = await fetch(queryUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'mcpActivities' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'ownerId' },
              op: 'EQUAL',
              value: { stringValue: uid },
            },
          },
          limit: 60,
        },
      }),
    });
    if (!res.ok) return [];
    const rows = (await res.json()) as Array<{
      document?: { name: string; fields?: Record<string, FirestoreValue> };
    }>;
    const activities: McpActivity[] = [];
    for (const row of rows) {
      const f = row.document?.fields;
      if (!f) continue;
      const obj: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(f)) {
        obj[k] = fromFirestoreValue(v);
      }
      if (!obj.id) continue;
      activities.push({
        id: String(obj.id),
        ownerId: String(obj.ownerId || uid),
        toolName: String(obj.toolName || 'unknown'),
        clientName: String(obj.clientName || 'MCP Client'),
        status: obj.status === 'error' ? 'error' : 'success',
        summary: String(obj.summary || ''),
        ...(obj.appId ? { appId: String(obj.appId) } : {}),
        ...(obj.appName ? { appName: String(obj.appName) } : {}),
        ...(obj.detail ? { detail: String(obj.detail) } : {}),
        createdAt: Number(obj.createdAt || Date.now()),
        updatedAt: Number(obj.updatedAt || Date.now()),
      });
    }
    return activities.sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
}

export async function saveSealedProviderRecordToFirestoreRest(
  uid: string,
  provider: 'github' | 'vercel',
  sealedValue: string,
  idToken: string,
): Promise<boolean> {
  const base = getFirestoreBasePaths();
  if (!base || !idToken || !uid || sealedValue.length > 3900) return false;
  const cleanId = sanitizeDocId(`oauth_${provider}`);
  const docName = `${base.docsRoot}/users/${uid}/memories/${cleanId}`;
  const docUrl = `https://firestore.googleapis.com/v1/${docName}`;
  const commitUrl = `https://firestore.googleapis.com/v1/${base.docsRoot}:commit`;

  try {
    const existingRes = await fetch(docUrl, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (!existingRes.ok && existingRes.status !== 404) {
      console.error(`Provider token Firestore read failed (${provider}): HTTP ${existingRes.status}`);
      return false;
    }
    const exists = existingRes.ok;
    const existingDoc = exists
      ? ((await existingRes.json()) as { fields?: Record<string, FirestoreValue> })
      : null;

    const fields: Record<string, FirestoreValue> = {
      id: { stringValue: cleanId },
      ownerId: { stringValue: uid },
      key: { stringValue: `__oauth_${provider}` },
      value: { stringValue: sealedValue },
      pinned: { booleanValue: false },
    };

    const updateTransforms: Array<{ fieldPath: string; setToServerValue: 'REQUEST_TIME' }> = [
      { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
    ];

    if (exists && existingDoc?.fields?.createdAt) {
      fields.createdAt = existingDoc.fields.createdAt;
    } else {
      updateTransforms.push({ fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' });
    }

    const writeRes = await fetch(commitUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        writes: [
          {
            ...(exists ? { currentDocument: { exists: true } } : { currentDocument: { exists: false } }),
            update: {
              name: docName,
              fields,
            },
            updateTransforms,
          },
        ],
      }),
    });
    const saved = await handleRestWriteQuotaCheck(writeRes);
    if (!saved) {
      console.error(`Provider token Firestore write failed (${provider}): HTTP ${writeRes.status}`);
    }
    return saved;
  } catch (err) {
    console.error(
      `Provider token Firestore persistence exception (${provider}):`,
      err instanceof Error ? err.message : 'Unknown persistence error',
    );
    return false;
  }
}

export async function loadSealedProviderRecordFromFirestoreRest(
  uid: string,
  provider: 'github' | 'vercel',
  idToken: string,
): Promise<string | null> {
  const base = getFirestoreBasePaths();
  if (!base || !idToken || !uid) return null;
  const cleanId = sanitizeDocId(`oauth_${provider}`);
  const docUrl = `https://firestore.googleapis.com/v1/${base.docsRoot}/users/${uid}/memories/${cleanId}`;

  try {
    const res = await fetch(docUrl, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (!res.ok) return null;
    const docData = (await res.json()) as { fields?: Record<string, FirestoreValue> };
    const val = fromFirestoreValue(docData.fields?.value);
    return typeof val === 'string' && val.length > 0 ? val : null;
  } catch {
    return null;
  }
}

export async function deleteSealedProviderRecordFromFirestoreRest(
  uid: string,
  provider: 'github' | 'vercel',
  idToken: string,
): Promise<boolean> {
  const base = getFirestoreBasePaths();
  if (!base || !idToken || !uid) return false;
  const cleanId = sanitizeDocId(`oauth_${provider}`);
  const docUrl = `https://firestore.googleapis.com/v1/${base.docsRoot}/users/${uid}/memories/${cleanId}`;

  try {
    const res = await fetch(docUrl, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${idToken}` },
    });
    return res.ok || res.status === 404;
  } catch {
    return false;
  }
}

export async function saveSealedCustomRecordToFirestoreRest(
  uid: string,
  docId: string,
  keyName: string,
  sealedValue: string,
  idToken: string,
): Promise<boolean> {
  const base = getFirestoreBasePaths();
  if (!base || !idToken || !uid || sealedValue.length > 3900) return false;
  const cleanId = sanitizeDocId(docId);
  const docName = `${base.docsRoot}/users/${uid}/memories/${cleanId}`;
  const docUrl = `https://firestore.googleapis.com/v1/${docName}`;
  const commitUrl = `https://firestore.googleapis.com/v1/${base.docsRoot}:commit`;

  try {
    const existingRes = await fetch(docUrl, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    const exists = existingRes.ok;
    const existingDoc = exists
      ? ((await existingRes.json()) as { fields?: Record<string, FirestoreValue> })
      : null;

    const fields: Record<string, FirestoreValue> = {
      id: { stringValue: cleanId },
      ownerId: { stringValue: uid },
      key: { stringValue: keyName.slice(0, 120) },
      value: { stringValue: sealedValue },
      pinned: { booleanValue: false },
    };

    const updateTransforms: Array<{ fieldPath: string; setToServerValue: 'REQUEST_TIME' }> = [
      { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
    ];
    if (exists && existingDoc?.fields?.createdAt) {
      fields.createdAt = existingDoc.fields.createdAt;
    } else {
      updateTransforms.push({ fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' });
    }

    const writeRes = await fetch(commitUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        writes: [
          {
            ...(exists ? { currentDocument: { exists: true } } : { currentDocument: { exists: false } }),
            update: { name: docName, fields },
            updateTransforms,
          },
        ],
      }),
    });
    return await handleRestWriteQuotaCheck(writeRes);
  } catch {
    return false;
  }
}

export async function loadSealedCustomRecordFromFirestoreRest(
  uid: string,
  docId: string,
  idToken: string,
): Promise<string | null> {
  const base = getFirestoreBasePaths();
  if (!base || !idToken || !uid) return null;
  const cleanId = sanitizeDocId(docId);
  const docUrl = `https://firestore.googleapis.com/v1/${base.docsRoot}/users/${uid}/memories/${cleanId}`;
  try {
    const res = await fetch(docUrl, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (!res.ok) return null;
    const docData = (await res.json()) as { fields?: Record<string, FirestoreValue> };
    const val = fromFirestoreValue(docData.fields?.value);
    return typeof val === 'string' && val.length > 0 ? val : null;
  } catch {
    return null;
  }
}

export async function deleteSealedCustomRecordFromFirestoreRest(
  uid: string,
  docId: string,
  idToken: string,
): Promise<boolean> {
  const base = getFirestoreBasePaths();
  if (!base || !idToken || !uid) return false;
  const cleanId = sanitizeDocId(docId);
  const docUrl = `https://firestore.googleapis.com/v1/${base.docsRoot}/users/${uid}/memories/${cleanId}`;
  try {
    const res = await fetch(docUrl, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${idToken}` },
    });
    return res.ok || res.status === 404;
  } catch {
    return false;
  }
}

