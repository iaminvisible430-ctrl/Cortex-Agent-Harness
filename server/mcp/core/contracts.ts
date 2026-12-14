import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import type {
  CortexErrorObject,
  CortexToolResult,
  ErrorCategory,
  ToolPermissionLevel,
  ToolResultStatus,
} from '../../../shared/types.ts';

export interface TelemetryLogEntry {
  id: string;
  timestamp: number;
  level: 'info' | 'warn' | 'error';
  operation_id?: string;
  correlation_id?: string;
  span?: string;
  uid?: string;
  message: string;
  metadata?: Record<string, unknown>;
}

export interface TraceSpanRecord {
  span_id: string;
  trace_id: string;
  name: string;
  operation_id?: string;
  started_at: number;
  ended_at?: number;
  duration_ms?: number;
  status: 'ok' | 'error';
  attributes?: Record<string, unknown>;
}

export interface OperationRecord {
  operation_id: string;
  correlation_id: string;
  uid: string;
  kind: string;
  project_id?: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'pending' | 'awaiting_approval';
  started_at: number;
  ended_at?: number;
  duration_ms?: number;
  cancelled?: boolean;
  summary: string;
  timeline: Array<{
    at: number;
    event: string;
    detail?: string;
  }>;
  result?: unknown;
}

export interface AuditEventRecord {
  id: string;
  timestamp: number;
  uid: string;
  action: string;
  target: string;
  environment?: string;
  status: 'success' | 'denied' | 'error';
  approval_id?: string;
  detail?: string;
}

export interface AlertRecord {
  id: string;
  created_at: number;
  severity: 'warning' | 'critical';
  rule: string;
  message: string;
  acknowledged: boolean;
  acknowledged_at?: number;
  acknowledged_by?: string;
}

export interface ApprovalRecord {
  approval_token: string;
  uid: string;
  action: string;
  target: string;
  environment: string;
  expected_impact: string;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  created_at: number;
  expires_at: number;
  decided_at?: number;
  decided_by?: string;
  consumed?: boolean;
}

export interface ProjectSnapshot {
  snapshot_id: string;
  project_id: string;
  label: string;
  created_at: number;
  file_count: number;
  files: Record<string, { path: string; content: string; language: string; updatedAt: number }>;
}

export interface DeploymentRecord {
  deployment_id: string;
  provider: string;
  project_id: string;
  project_name: string;
  target: 'preview' | 'production';
  status: 'queued' | 'building' | 'ready' | 'failed' | 'cancelled' | 'unknown';
  deployment_url: string;
  inspect_url: string;
  framework?: string;
  created_at: number;
  duration_ms?: number;
  uid: string;
  verified_live?: boolean;
  verified_status?: number;
}

export interface ProjectMemoryContext {
  project_id: string;
  summary: string;
  framework?: string;
  conventions: string[];
  deployment_targets: string[];
  constraints: string[];
  decisions: Array<{
    id: string;
    title: string;
    decision: string;
    rationale: string;
    recorded_at: number;
  }>;
  recent_changes: Array<{
    at: number;
    summary: string;
  }>;
  updated_at: number;
}

interface CoreObservabilityState {
  metrics: Record<string, number>;
  logs: TelemetryLogEntry[];
  spans: TraceSpanRecord[];
  operations: Map<string, OperationRecord>;
  audits: AuditEventRecord[];
  alerts: AlertRecord[];
  approvals: Map<string, ApprovalRecord>;
  snapshots: Map<string, ProjectSnapshot[]>;
  deployments: Map<string, DeploymentRecord[]>;
  projectMemory: Map<string, ProjectMemoryContext>;
  envVault: Map<string, Map<string, Map<string, { valueEnc: string; isSecret: boolean; updatedAt: number }>>>;
  runtimeSecretValues: Set<string>;
  rateWindows: Map<string, number[]>;
}

const g = globalThis as unknown as { __cortexCoreState?: CoreObservabilityState };
if (!g.__cortexCoreState) {
  g.__cortexCoreState = {
    metrics: {
      mcp_tool_calls_total: 0,
      mcp_tool_call_duration_ms: 0,
      mcp_tool_errors_total: 0,
      workflow_runs_total: 0,
      workflow_duration_ms: 0,
      runtime_command_duration_ms: 0,
      build_duration_ms: 0,
      build_failures_total: 0,
      deployment_duration_ms: 0,
      deployment_success_total: 0,
      deployment_failures_total: 0,
      provider_request_errors_total: 0,
      browser_test_failures_total: 0,
      active_operations: 0,
      job_queue_depth: 0,
    },
    logs: [],
    spans: [],
    operations: new Map(),
    audits: [],
    alerts: [],
    approvals: new Map(),
    snapshots: new Map(),
    deployments: new Map(),
    projectMemory: new Map(),
    envVault: new Map(),
    runtimeSecretValues: new Set(),
    rateWindows: new Map(),
  };
}
export const coreState = g.__cortexCoreState;

function getSealKey(): Buffer {
  const seed =
    process.env['MCP_SIGNING_SECRET'] ||
    process.env['GEMINI_API_KEY'] ||
    process.env['GITHUB_CLIENT_SECRET'] ||
    'cortex-local-ephemeral-seal-key';
  return createHash('sha256').update(`cortex_core_seal:${seed}`).digest();
}

export function sealSecretString(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', getSealKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64url');
}

export function unsealSecretString(sealed: string): string | null {
  try {
    const buf = Buffer.from(sealed, 'base64url');
    if (buf.length <= 28) return null;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const enc = buf.subarray(28);
    const dec = createDecipheriv('aes-256-gcm', getSealKey(), iv);
    dec.setAuthTag(tag);
    return Buffer.concat([dec.update(enc), dec.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function registerRuntimeSecret(secret: string | undefined | null): void {
  const clean = typeof secret === 'string' ? secret.trim() : '';
  if (clean.length >= 8) {
    coreState.runtimeSecretValues.add(clean);
  }
}

const SECRET_REGEXES: Array<[RegExp, string]> = [
  [/(Bearer\s+)(?!ctx_prv_)[A-Za-z0-9._\-+/=]{8,}/gi, '$1[REDACTED]'],
  [/\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_\-]{12,})\b/g, '[REDACTED_API_KEY]'],
  [/\b(AIza[0-9A-Za-z\-_]{20,})\b/g, '[REDACTED_GOOGLE_KEY]'],
  [/\b(gh[pousr]_[A-Za-z0-9_]{16,})\b/g, '[REDACTED_GITHUB_TOKEN]'],
  [/\b(vcp_[A-Za-z0-9_\-]{16,})\b/g, '[REDACTED_VERCEL_TOKEN]'],
  [/\b(ctx_(?:mcp|oauth|ref|sec|code)_[A-Za-z0-9._\-]+)\b/g, '[REDACTED_CORTEX_TOKEN]'],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/((?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:)[^@\s]+(@)/gi, '$1[REDACTED]$2'],
  [/((?:api[_-]?key|secret|password|passwd|(?<!preview_)token|authorization)\s*[:=]\s*["']?)(?!ctx_prv_)[^\s"',;}{]{6,}/gi, '$1[REDACTED]'],
];

export function redactString(input: string, extraSecrets: string[] = []): string {
  let out = input;
  for (const [re, rep] of SECRET_REGEXES) {
    out = out.replace(re, rep);
  }
  const allSecrets = [...coreState.runtimeSecretValues, ...extraSecrets].filter((s) => s.length >= 8);
  for (const sec of allSecrets) {
    if (out.includes(sec)) {
      out = out.split(sec).join('[REDACTED]');
    }
  }
  return out;
}

export function redactSecrets<T>(value: T, extraSecrets: string[] = [], depth = 0): T {
  if (depth > 12 || value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value, extraSecrets) as unknown as T;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item, extraSecrets, depth + 1)) as unknown as T;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const lower = k.toLowerCase();
      if (
        (lower === 'apikey' ||
          lower === 'api_key' ||
          lower === 'secret' ||
          lower === 'password' ||
          lower === 'access_token' ||
          lower === 'refresh_token' ||
          lower === 'private_key' ||
          lower === 'authorization') &&
        typeof v === 'string' &&
        v.length > 0 &&
        !v.includes('[REDACTED')
      ) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSecrets(v, extraSecrets, depth + 1);
      }
    }
    return out as T;
  }
  return value;
}

export function makeErrorObject(
  code: string,
  message: string,
  category: ErrorCategory,
  opts?: {
    retryable?: boolean;
    details?: string;
    suggested_resolution?: string;
  },
): CortexErrorObject {
  return {
    code,
    message: redactString(message),
    category,
    retryable: Boolean(opts?.retryable),
    ...(opts?.details ? { details_redacted: redactString(opts.details) } : {}),
    ...(opts?.suggested_resolution ? { suggested_resolution: opts.suggested_resolution } : {}),
  };
}

export function makeToolResult<T>(
  status: ToolResultStatus,
  summary: string,
  opts?: {
    data?: T;
    warnings?: string[];
    errors?: CortexErrorObject[];
    operation_id?: string;
    next_actions?: string[];
  },
): CortexToolResult<T> {
  return redactSecrets({
    status,
    summary,
    ...(opts?.data !== undefined ? { data: opts.data } : {}),
    ...(opts?.warnings && opts.warnings.length > 0 ? { warnings: opts.warnings } : {}),
    ...(opts?.errors && opts.errors.length > 0 ? { errors: opts.errors } : {}),
    ...(opts?.operation_id ? { operation_id: opts.operation_id } : {}),
    ...(opts?.next_actions && opts.next_actions.length > 0 ? { next_actions: opts.next_actions } : {}),
  });
}

export function normalizeSafeWorkspacePath(rawPath: string): { ok: true; path: string } | { ok: false; error: string } {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return { ok: false, error: 'File path is required.' };
  if (trimmed.includes('\0')) return { ok: false, error: 'Null bytes are forbidden in file paths.' };
  const slashNormalized = trimmed.replace(/\\/g, '/');
  if (slashNormalized.startsWith('/') || /^[A-Za-z]:\//.test(slashNormalized)) {
    const stripped = slashNormalized.replace(/^\/+/, '');
    if (stripped.includes('..') || /^[A-Za-z]:\//.test(slashNormalized)) {
      return { ok: false, error: `Absolute or escaping path rejected: ${trimmed}` };
    }
  }
  const segments = slashNormalized.replace(/^\/+/, '').split('/');
  const cleanSegments: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      return { ok: false, error: `Path traversal segment ".." is forbidden: ${trimmed}` };
    }
    cleanSegments.push(seg);
  }
  const finalPath = cleanSegments.join('/');
  if (!finalPath) return { ok: false, error: 'Resolved workspace path is empty.' };
  return { ok: true, path: finalPath };
}

export function isSensitiveSecretFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    lower === '.env' ||
    lower === '.env.local' ||
    lower === '.env.production' ||
    lower === '.env.development' ||
    lower.endsWith('/.env') ||
    lower.endsWith('.pem') ||
    lower.endsWith('.key') ||
    lower.includes('id_rsa') ||
    lower.includes('credentials.json')
  );
}

export function validatePublicHttpUrl(
  rawUrl: string,
  options?: { requireHttps?: boolean },
): { ok: true; url: URL } | { ok: false; error: CortexErrorObject } {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl ?? '').trim());
  } catch {
    return {
      ok: false,
      error: makeErrorObject('INVALID_URL', 'Invalid URL syntax.', 'validation', {
        suggested_resolution: 'Provide a full https:// URL.',
      }),
    };
  }
  if (options?.requireHttps && parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: makeErrorObject('HTTPS_REQUIRED', 'HTTPS is required for external endpoints.', 'security'),
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: makeErrorObject('UNSUPPORTED_PROTOCOL', `Unsupported URL protocol: ${parsed.protocol}`, 'security'),
    };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^10\./.test(host) ||
    /^127\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^fc00:|^fe80:|^fd/i.test(host)
  ) {
    return {
      ok: false,
      error: makeErrorObject(
        'SSRF_BLOCKED',
        `Access to internal, loopback, or private network address "${host}" is blocked.`,
        'security',
        { suggested_resolution: 'Use a public internet hostname.' },
      ),
    };
  }
  return { ok: true, url: parsed };
}

export function incMetric(name: string, delta = 1): void {
  coreState.metrics[name] = (coreState.metrics[name] ?? 0) + delta;
}

export function recordLog(
  level: TelemetryLogEntry['level'],
  message: string,
  opts?: { operation_id?: string; correlation_id?: string; span?: string; uid?: string; metadata?: Record<string, unknown> },
): void {
  const entry: TelemetryLogEntry = {
    id: `log_${randomUUID().slice(0, 8)}`,
    timestamp: Date.now(),
    level,
    ...(opts?.operation_id ? { operation_id: opts.operation_id } : {}),
    ...(opts?.correlation_id ? { correlation_id: opts.correlation_id } : {}),
    ...(opts?.span ? { span: opts.span } : {}),
    ...(opts?.uid ? { uid: opts.uid } : {}),
    message: redactString(message),
    ...(opts?.metadata ? { metadata: redactSecrets(opts.metadata) } : {}),
  };
  coreState.logs.unshift(entry);
  if (coreState.logs.length > 500) coreState.logs.length = 500;
}

export function startSpan(
  name: string,
  traceId: string,
  operationId?: string,
  attributes?: Record<string, unknown>,
): (status?: 'ok' | 'error') => TraceSpanRecord {
  const spanId = `sp_${randomUUID().slice(0, 8)}`;
  const startedAt = Date.now();
  const rec: TraceSpanRecord = {
    span_id: spanId,
    trace_id: traceId,
    name,
    ...(operationId ? { operation_id: operationId } : {}),
    started_at: startedAt,
    status: 'ok',
    ...(attributes ? { attributes: redactSecrets(attributes) } : {}),
  };
  coreState.spans.unshift(rec);
  if (coreState.spans.length > 500) coreState.spans.length = 500;
  return (status = 'ok') => {
    rec.ended_at = Date.now();
    rec.duration_ms = Math.max(0, rec.ended_at - startedAt);
    rec.status = status;
    return rec;
  };
}

export function createOperation(
  uid: string,
  kind: string,
  summary: string,
  opts?: { project_id?: string; correlation_id?: string },
): OperationRecord {
  const operation_id = `op_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const correlation_id = opts?.correlation_id || `corr_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const rec: OperationRecord = {
    operation_id,
    correlation_id,
    uid,
    kind,
    ...(opts?.project_id ? { project_id: opts.project_id } : {}),
    status: 'running',
    started_at: Date.now(),
    summary: redactString(summary),
    timeline: [{ at: Date.now(), event: 'operation.started', detail: redactString(summary) }],
  };
  coreState.operations.set(operation_id, rec);
  incMetric('active_operations', 1);
  return rec;
}

export function finishOperation(
  operation_id: string,
  status: OperationRecord['status'],
  summary: string,
  result?: unknown,
): OperationRecord | undefined {
  const rec = coreState.operations.get(operation_id);
  if (!rec) return undefined;
  if (rec.status === 'running' || rec.status === 'pending' || rec.status === 'awaiting_approval') {
    coreState.metrics.active_operations = Math.max(0, (coreState.metrics.active_operations ?? 1) - 1);
  }
  rec.status = status;
  rec.ended_at = Date.now();
  rec.duration_ms = Math.max(0, rec.ended_at - rec.started_at);
  rec.summary = redactString(summary);
  if (result !== undefined) rec.result = redactSecrets(result);
  rec.timeline.push({ at: Date.now(), event: `operation.${status}`, detail: rec.summary });
  return rec;
}

export function recordAuditEvent(
  uid: string,
  action: string,
  target: string,
  status: AuditEventRecord['status'],
  opts?: { environment?: string; approval_id?: string; detail?: string },
): AuditEventRecord {
  const ev: AuditEventRecord = {
    id: `aud_${randomUUID().slice(0, 10)}`,
    timestamp: Date.now(),
    uid,
    action,
    target: redactString(target),
    ...(opts?.environment ? { environment: opts.environment } : {}),
    status,
    ...(opts?.approval_id ? { approval_id: opts.approval_id } : {}),
    ...(opts?.detail ? { detail: redactString(opts.detail) } : {}),
  };
  coreState.audits.unshift(ev);
  if (coreState.audits.length > 400) coreState.audits.length = 400;
  return ev;
}

export function raiseAlert(rule: string, severity: 'warning' | 'critical', message: string): AlertRecord {
  const existing = coreState.alerts.find((a) => !a.acknowledged && a.rule === rule);
  if (existing) {
    existing.message = redactString(message);
    return existing;
  }
  const alert: AlertRecord = {
    id: `alt_${randomUUID().slice(0, 8)}`,
    created_at: Date.now(),
    severity,
    rule,
    message: redactString(message),
    acknowledged: false,
  };
  coreState.alerts.unshift(alert);
  if (coreState.alerts.length > 100) coreState.alerts.length = 100;
  return alert;
}

export function createApprovalRequest(params: {
  uid: string;
  action: string;
  target: string;
  environment?: string;
  expected_impact?: string;
  ttlMs?: number;
}): ApprovalRecord {
  const token = `apr_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const now = Date.now();
  const record: ApprovalRecord = {
    approval_token: token,
    uid: params.uid,
    action: params.action,
    target: params.target,
    environment: params.environment || 'production',
    expected_impact:
      params.expected_impact || `Execute "${params.action}" against "${params.target}"`,
    status: 'pending',
    created_at: now,
    expires_at: now + (params.ttlMs ?? 15 * 60 * 1000),
  };
  coreState.approvals.set(token, record);
  recordAuditEvent(params.uid, 'approval.requested', `${params.action}:${params.target}`, 'success', {
    environment: record.environment,
    approval_id: token,
    detail: record.expected_impact,
  });
  return record;
}

export function decideApprovalRequest(
  token: string,
  uid: string,
  approved: boolean,
): ApprovalRecord | null {
  const rec = coreState.approvals.get(token);
  if (!rec || rec.uid !== uid) return null;
  if (Date.now() > rec.expires_at) {
    rec.status = 'expired';
    return rec;
  }
  rec.status = approved ? 'approved' : 'denied';
  rec.decided_at = Date.now();
  rec.decided_by = uid;
  recordAuditEvent(uid, `approval.${rec.status}`, `${rec.action}:${rec.target}`, approved ? 'success' : 'denied', {
    environment: rec.environment,
    approval_id: token,
  });
  return rec;
}

export function consumeApprovalToken(
  token: string | undefined,
  expected: { uid: string; action: string; target: string; environment?: string },
): { ok: true; record: ApprovalRecord } | { ok: false; error: CortexErrorObject } {
  if (!token) {
    return {
      ok: false,
      error: makeErrorObject(
        'APPROVAL_REQUIRED',
        `Action "${expected.action}" on "${expected.target}" requires explicit approval before execution.`,
        'authorization',
        {
          suggested_resolution: `Call request_action_approval with action="${expected.action}", target="${expected.target}", environment="${expected.environment || 'production'}".`,
        },
      ),
    };
  }
  const rec = coreState.approvals.get(token);
  if (!rec || rec.uid !== expected.uid) {
    return {
      ok: false,
      error: makeErrorObject('INVALID_APPROVAL', 'Approval token is invalid for this account.', 'authorization'),
    };
  }
  if (Date.now() > rec.expires_at) {
    rec.status = 'expired';
    return {
      ok: false,
      error: makeErrorObject('APPROVAL_EXPIRED', 'Approval token has expired.', 'authorization'),
    };
  }
  if (rec.status !== 'approved') {
    return {
      ok: false,
      error: makeErrorObject(
        'APPROVAL_NOT_GRANTED',
        `Approval token status is "${rec.status}".`,
        'authorization',
      ),
    };
  }
  if (rec.consumed) {
    return {
      ok: false,
      error: makeErrorObject('APPROVAL_REUSED', 'Approval token has already been used.', 'authorization'),
    };
  }
  if (
    rec.action !== expected.action ||
    rec.target !== expected.target ||
    (expected.environment && rec.environment !== expected.environment)
  ) {
    return {
      ok: false,
      error: makeErrorObject(
        'APPROVAL_SCOPE_MISMATCH',
        'Approval token is bound to a different action, target, or environment.',
        'authorization',
      ),
    };
  }
  rec.consumed = true;
  return { ok: true, record: rec };
}

export function checkRateLimit(uid: string, bucket = 'mcp', maxPerMinute = 120): boolean {
  const key = `${uid}:${bucket}`;
  const now = Date.now();
  const windowStart = now - 60_000;
  const entries = (coreState.rateWindows.get(key) ?? []).filter((t) => t > windowStart);
  if (entries.length >= maxPerMinute) {
    coreState.rateWindows.set(key, entries);
    return false;
  }
  entries.push(now);
  coreState.rateWindows.set(key, entries);
  return true;
}

export async function withTransientRetry<T>(
  fn: () => Promise<T>,
  opts?: { retries?: number; baseDelayMs?: number },
): Promise<T> {
  const retries = opts?.retries ?? 2;
  const baseDelayMs = opts?.baseDelayMs ?? 300;
  let lastErr: unknown;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const transient = /429|502|503|504|timeout|ETIMEDOUT|ECONNRESET|rate/i.test(msg);
      if (!transient || i === retries) throw err;
      await new Promise((r) => setTimeout(r, baseDelayMs * Math.pow(2, i)));
    }
  }
  throw lastErr;
}

export interface ToolPolicySpec {
  permission: ToolPermissionLevel;
  requiresApproval?: boolean;
  mutating?: boolean;
}

const lockGlobal = globalThis as unknown as { __cortexProjectLocks?: Map<string, Promise<unknown>> };
if (!lockGlobal.__cortexProjectLocks) {
  lockGlobal.__cortexProjectLocks = new Map();
}
const projectLocks = lockGlobal.__cortexProjectLocks;

export async function withProjectLock<T>(
  uid: string,
  projectId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = `${uid}:${projectId || '_default'}`;
  const prev = projectLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = prev.then(() => gate, () => gate);
  projectLocks.set(key, queued);

  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (projectLocks.get(key) === queued) {
      projectLocks.delete(key);
    }
  }
}
