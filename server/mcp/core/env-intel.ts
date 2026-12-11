import type { AccountApp } from '../../../shared/types.ts';
import {
  coreState,
  makeErrorObject,
  recordAuditEvent,
  registerRuntimeSecret,
  sealSecretString,
  unsealSecretString,
} from './contracts.ts';
import type { CortexErrorObject } from '../../../shared/types.ts';

export type EnvScope = 'development' | 'preview' | 'staging' | 'production';

export interface EnvVarSchemaEntry {
  name: string;
  required: boolean;
  visibility: 'public_client' | 'private_server';
  description: string;
  consumer_files: string[];
  public_warning?: string;
}

export interface EnvVariableStatus {
  name: string;
  visibility: 'public_client' | 'private_server';
  configured: boolean;
  secret_ref: string | null;
  masked_preview: string | null;
  updated_at: number | null;
}

const VALID_ENV_KEY_RE = /^[A-Z][A-Z0-9_]{1,127}$/;

const PUBLIC_PREFIXES = ['VITE_', 'NEXT_PUBLIC_', 'PUBLIC_', 'REACT_APP_', 'NUXT_PUBLIC_'];

export function isPublicClientEnvName(name: string): boolean {
  return PUBLIC_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function isSensitiveNameForPublicPrefix(name: string): boolean {
  return /(SECRET|PRIVATE|PASSWORD|PASSWD|SERVICE_ROLE|ADMIN_KEY|DATABASE_URL|API_SECRET)/i.test(name);
}

function getProjectEnvScopeMap(
  uid: string,
  projectId: string,
  scope: EnvScope,
): Map<string, { valueEnc: string; isSecret: boolean; updatedAt: number }> {
  const bucketKey = `${uid}:${projectId}`;
  let byProject = coreState.envVault.get(bucketKey);
  if (!byProject) {
    byProject = new Map();
    coreState.envVault.set(bucketKey, byProject);
  }
  let byScope = byProject.get(scope);
  if (!byScope) {
    byScope = new Map();
    byProject.set(scope, byScope);
  }
  return byScope;
}

export function scanEnvRequirements(app: Pick<AccountApp, 'id' | 'files'>): {
  schema: EnvVarSchemaEntry[];
  warnings: string[];
  dotenv_files_found: string[];
} {
  const byName = new Map<string, { files: Set<string>; fromExample: boolean }>();
  const dotenvFiles: string[] = [];

  const ensure = (name: string, filePath: string, fromExample = false) => {
    if (!VALID_ENV_KEY_RE.test(name)) return;
    if (name === 'NODE_ENV' || name === 'VERCEL' || name === 'VERCEL_ENV') return;
    const cur = byName.get(name) ?? { files: new Set<string>(), fromExample: false };
    cur.files.add(filePath);
    if (fromExample) cur.fromExample = true;
    byName.set(name, cur);
  };

  for (const file of Object.values(app.files)) {
    const lower = file.path.toLowerCase();
    if (lower === '.env' || lower.startsWith('.env.') || lower.endsWith('/.env')) {
      dotenvFiles.push(file.path);
    }

    if (lower.endsWith('.env.example') || lower === '.env.template' || lower === '.env') {
      for (const line of file.content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq > 0) {
          ensure(trimmed.slice(0, eq).trim(), file.path, true);
        }
      }
      continue;
    }

    // process.env.VAR or process.env['VAR']
    for (const m of file.content.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) {
      ensure(m[1], file.path);
    }
    for (const m of file.content.matchAll(/process\.env\[['"]([A-Z][A-Z0-9_]+)['"]\]/g)) {
      ensure(m[1], file.path);
    }
    // import.meta.env.VITE_...
    for (const m of file.content.matchAll(/import\.meta\.env\.([A-Z][A-Z0-9_]+)/g)) {
      ensure(m[1], file.path);
    }
  }

  const warnings: string[] = [];
  const schema: EnvVarSchemaEntry[] = [];
  for (const [name, meta] of [...byName.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const isPublic = isPublicClientEnvName(name);
    let publicWarning: string | undefined;
    if (isPublic) {
      publicWarning =
        'Prefixed public variable: bundled into browser-accessible client JavaScript. Never store private API keys here.';
      if (isSensitiveNameForPublicPrefix(name)) {
        warnings.push(
          `SECURITY WARNING: "${name}" uses a public browser prefix while appearing to hold a private secret.`,
        );
      }
    }
    schema.push({
      name,
      required: meta.fromExample || meta.files.size > 0,
      visibility: isPublic ? 'public_client' : 'private_server',
      description: isPublic
        ? 'Client-bundled public configuration variable'
        : 'Server-side environment variable or secret',
      consumer_files: [...meta.files].sort(),
      ...(publicWarning ? { public_warning: publicWarning } : {}),
    });
  }

  if (dotenvFiles.some((p) => p === '.env' || p === '.env.local' || p === '.env.production')) {
    warnings.push(
      `Found local dotenv file(s) (${dotenvFiles.join(', ')}). Never push real .env files to public GitHub repositories.`,
    );
  }

  return { schema, warnings, dotenv_files_found: dotenvFiles };
}

export function getEnvStatusForProject(
  uid: string,
  app: Pick<AccountApp, 'id' | 'files'>,
  scope: EnvScope = 'production',
): {
  scope: EnvScope;
  variables: EnvVariableStatus[];
  missing_required: string[];
  warnings: string[];
} {
  const { schema, warnings } = scanEnvRequirements(app);
  const stored = getProjectEnvScopeMap(uid, app.id, scope);
  const allNames = new Set<string>([...schema.map((s) => s.name), ...stored.keys()]);

  const variables: EnvVariableStatus[] = [];
  const missing: string[] = [];

  for (const name of [...allNames].sort()) {
    const rec = stored.get(name);
    const schemaEntry = schema.find((s) => s.name === name);
    const isPublic = isPublicClientEnvName(name);
    if (!rec && schemaEntry?.required) {
      missing.push(name);
    }
    variables.push({
      name,
      visibility: isPublic ? 'public_client' : 'private_server',
      configured: Boolean(rec),
      secret_ref: rec ? `ctx_ref_${app.id}_${scope}_${name}` : null,
      masked_preview: rec ? (rec.isSecret ? '[ENCRYPTED_SECRET]' : '[CONFIGURED]') : null,
      updated_at: rec?.updatedAt ?? null,
    });
  }

  return { scope, variables, missing_required: missing, warnings };
}

export function validateEnvKeyName(name: string): CortexErrorObject | null {
  if (!VALID_ENV_KEY_RE.test(name)) {
    return makeErrorObject(
      'INVALID_ENV_KEY',
      `Environment variable name "${name}" must match ^[A-Z][A-Z0-9_]{1,127}$.`,
      'validation',
    );
  }
  return null;
}

export function setProjectEnvVariable(params: {
  uid: string;
  projectId: string;
  scope: EnvScope;
  name: string;
  value: string;
  isSecret?: boolean;
}): {
  existed: boolean;
  secret_ref: string;
  visibility: 'public_client' | 'private_server';
  warning?: string;
} {
  const map = getProjectEnvScopeMap(params.uid, params.projectId, params.scope);
  const existed = map.has(params.name);
  const visibility = isPublicClientEnvName(params.name) ? 'public_client' : 'private_server';
  const isSecret = params.isSecret ?? visibility === 'private_server';

  if (isSecret) {
    registerRuntimeSecret(params.value);
  }

  map.set(params.name, {
    valueEnc: sealSecretString(params.value),
    isSecret,
    updatedAt: Date.now(),
  });

  recordAuditEvent(params.uid, existed ? 'env.updated' : 'env.created', `${params.projectId}:${params.name}`, 'success', {
    environment: params.scope,
    detail: `visibility=${visibility}; value redacted`,
  });

  return {
    existed,
    secret_ref: `ctx_ref_${params.projectId}_${params.scope}_${params.name}`,
    visibility,
    ...(visibility === 'public_client' && isSensitiveNameForPublicPrefix(params.name)
      ? {
          warning: `${params.name} uses a public browser prefix and will be exposed in client bundles.`,
        }
      : {}),
  };
}

export function deleteProjectEnvVariable(
  uid: string,
  projectId: string,
  scope: EnvScope,
  name: string,
): boolean {
  const map = getProjectEnvScopeMap(uid, projectId, scope);
  const existed = map.delete(name);
  if (existed) {
    recordAuditEvent(uid, 'env.deleted', `${projectId}:${name}`, 'success', {
      environment: scope,
    });
  }
  return existed;
}

export function hasProjectEnvVariable(
  uid: string,
  projectId: string,
  scope: EnvScope,
  name: string,
): boolean {
  return getProjectEnvScopeMap(uid, projectId, scope).has(name);
}

export function compareProjectEnvScopes(
  uid: string,
  projectId: string,
  left: EnvScope,
  right: EnvScope,
): {
  left: EnvScope;
  right: EnvScope;
  only_in_left: string[];
  only_in_right: string[];
  in_both: string[];
} {
  const lKeys = new Set(getProjectEnvScopeMap(uid, projectId, left).keys());
  const rKeys = new Set(getProjectEnvScopeMap(uid, projectId, right).keys());
  const only_in_left = [...lKeys].filter((k) => !rKeys.has(k)).sort();
  const only_in_right = [...rKeys].filter((k) => !lKeys.has(k)).sort();
  const in_both = [...lKeys].filter((k) => rKeys.has(k)).sort();
  return { left, right, only_in_left, only_in_right, in_both };
}

export async function syncProjectEnvToVercel(params: {
  uid: string;
  projectId: string;
  vercelToken: string;
  vercelProjectNameOrId: string;
  scope: EnvScope;
  teamId?: string;
  keys?: string[];
}): Promise<{
  synced: string[];
  failed: Array<{ key: string; error: string }>;
  verified_remote_keys: string[];
}> {
  const localMap = getProjectEnvScopeMap(params.uid, params.projectId, params.scope);
  const targetKeys = params.keys?.length ? params.keys : [...localMap.keys()];
  const qs = params.teamId ? `?teamId=${encodeURIComponent(params.teamId)}` : '';
  const headers = {
    Authorization: `Bearer ${params.vercelToken}`,
    'Content-Type': 'application/json',
  };
  const vercelTarget = params.scope === 'staging' ? 'preview' : params.scope;

  const synced: string[] = [];
  const failed: Array<{ key: string; error: string }> = [];

  for (const key of targetKeys) {
    const rec = localMap.get(key);
    if (!rec) {
      failed.push({ key, error: 'Variable not configured in local Cortex env vault.' });
      continue;
    }
    const plain = unsealSecretString(rec.valueEnc);
    if (plain === null) {
      failed.push({ key, error: 'Unable to unseal encrypted secret.' });
      continue;
    }

    const res = await fetch(
      `https://api.vercel.com/v10/projects/${encodeURIComponent(params.vercelProjectNameOrId)}/env${qs}${qs ? '&' : '?'}upsert=true`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          key,
          value: plain,
          type: rec.isSecret ? 'encrypted' : 'plain',
          target: [vercelTarget],
        }),
      },
    );
    if (res.ok) {
      synced.push(key);
    } else {
      const errJson = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      failed.push({ key, error: errJson.error?.message || `Vercel HTTP ${res.status}` });
    }
  }

  let verifiedRemoteKeys: string[] = [];
  try {
    const listRes = await fetch(
      `https://api.vercel.com/v9/projects/${encodeURIComponent(params.vercelProjectNameOrId)}/env${qs}`,
      { headers },
    );
    if (listRes.ok) {
      const listJson = (await listRes.json()) as { envs?: Array<{ key?: string }> };
      verifiedRemoteKeys = (listJson.envs ?? [])
        .map((e) => e.key)
        .filter((k): k is string => Boolean(k));
    }
  } catch {
    // Best-effort remote name verification
  }

  recordAuditEvent(
    params.uid,
    'env.synced_vercel',
    `${params.vercelProjectNameOrId}`,
    failed.length === 0 ? 'success' : 'error',
    {
      environment: params.scope,
      detail: `synced=${synced.join(',') || 'none'}; failed=${failed.length}`,
    },
  );

  return { synced, failed, verified_remote_keys: verifiedRemoteKeys };
}

export function getEnvSecretReferenceInfo(
  uid: string,
  projectId: string,
  scope: EnvScope,
  name: string,
): {
  exists: boolean;
  secret_ref: string;
  visibility: 'public_client' | 'private_server';
  updated_at: number | null;
} {
  const rec = getProjectEnvScopeMap(uid, projectId, scope).get(name);
  return {
    exists: Boolean(rec),
    secret_ref: `ctx_ref_${projectId}_${scope}_${name}`,
    visibility: isPublicClientEnvName(name) ? 'public_client' : 'private_server',
    updated_at: rec?.updatedAt ?? null,
  };
}
