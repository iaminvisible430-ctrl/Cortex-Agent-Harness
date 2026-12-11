import type { Request, Response } from 'express';
import { GoogleGenAI, type FunctionDeclaration } from '@google/genai';
import type { AiProviderId, AiProviderPublicConfig, AiProvidersStatus } from '../../shared/types.ts';
import {
  registerRuntimeSecret,
  sealSecretString,
  unsealSecretString,
  validatePublicHttpUrl,
} from '../mcp/core/contracts.ts';
import {
  loadSealedCustomRecordFromFirestoreRest,
  resolveFirebaseIdTokenForUid,
  saveSealedCustomRecordToFirestoreRest,
} from '../mcp/firestore-rest.ts';
import { resolveOrIssueClientSessionId, verifyClientSessionId, PROVIDER_CLIENT_HEADER } from '../mcp/provider-oauth.ts';

export interface StoredAiProviderEntry {
  provider: AiProviderId;
  apiKey: string;
  model: string;
  baseUrl?: string;
  label?: string;
  verifiedAt?: number;
  error?: string;
}

export interface StoredAiVaultState {
  activeProvider: AiProviderId;
  entries: Partial<Record<AiProviderId, StoredAiProviderEntry>>;
}

const BYOK_COOKIE = 'ctx_ai_byok_v1';

interface GlobalByokState {
  byKey: Map<string, StoredAiVaultState>;
}

const g = globalThis as unknown as { __cortexAiByokState?: GlobalByokState };
if (!g.__cortexAiByokState) {
  g.__cortexAiByokState = { byKey: new Map() };
}
const store = g.__cortexAiByokState.byKey;

export const PROVIDER_DEFAULTS: Record<
  AiProviderId,
  { label: string; defaultModel: string; defaultBaseUrl?: string; suggestedModels: string[] }
> = {
  gemini: {
    label: 'Google Gemini',
    defaultModel: 'gemini-2.5-flash',
    suggestedModels: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-4-hydrogen'],
  },
  openai: {
    label: 'OpenAI (GPT)',
    defaultModel: 'gpt-4o',
    defaultBaseUrl: 'https://api.openai.com/v1',
    suggestedModels: ['gpt-4o', 'gpt-4.1', 'o3-mini'],
  },
  claude: {
    label: 'Anthropic (Claude)',
    defaultModel: 'claude-sonnet-4-20250514',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    suggestedModels: ['claude-sonnet-4-20250514', 'claude-3-7-sonnet-latest', 'claude-3-5-haiku-latest'],
  },
  custom: {
    label: 'Custom OpenAI-Compatible Endpoint',
    defaultModel: 'gpt-4o-mini',
    defaultBaseUrl: '',
    suggestedModels: ['gpt-4o-mini', 'llama-3.3-70b-versatile', 'deepseek-chat', 'qwen-2.5-coder-32b-instruct'],
  },
};

function makeKeyHint(key: string): string {
  const clean = key.trim();
  if (clean.length <= 8) return '****';
  return `${clean.slice(0, 4)}...${clean.slice(-4)}`;
}

function getKeys(uid?: string, clientSessionId?: string): string[] {
  const keys: string[] = [];
  if (uid) keys.push(`uid:${uid}`);
  if (clientSessionId) keys.push(`cs:${clientSessionId}`);
  return keys;
}

function getCookieBaseOptions(req: Request) {
  const proto = req.headers['x-forwarded-proto'];
  const isHttps =
    req.secure ||
    (typeof proto === 'string' && proto.split(',')[0].trim() === 'https') ||
    req.headers.host?.includes('vercel.app');
  return {
    httpOnly: true,
    sameSite: (isHttps ? 'none' : 'lax') as 'none' | 'lax',
    secure: Boolean(isHttps),
    path: '/',
    maxAge: 30 * 24 * 60 * 60 * 1000,
  };
}

function parseCookies(req: Request): Record<string, string> {
  const raw = req.headers.cookie;
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function registerVaultSecrets(vault: StoredAiVaultState): void {
  for (const entry of Object.values(vault.entries)) {
    if (entry?.apiKey) registerRuntimeSecret(entry.apiKey);
  }
}

export async function readAiVaultAsync(opts: {
  req?: Request;
  uid?: string;
  fbIdToken?: string | null;
  clientSessionId?: string;
}): Promise<StoredAiVaultState> {
  const csId =
    verifyClientSessionId(opts.clientSessionId) ||
    (opts.req
      ? verifyClientSessionId(
          Array.isArray(opts.req.headers[PROVIDER_CLIENT_HEADER])
            ? opts.req.headers[PROVIDER_CLIENT_HEADER][0]
            : opts.req.headers[PROVIDER_CLIENT_HEADER],
        )
      : null) ||
    undefined;

  for (const k of getKeys(opts.uid, csId)) {
    const hit = store.get(k);
    if (hit) {
      registerVaultSecrets(hit);
      return hit;
    }
  }

  if (opts.req) {
    const cookies = parseCookies(opts.req);
    const sealed = cookies[BYOK_COOKIE];
    if (sealed) {
      const plain = unsealSecretString(sealed);
      if (plain) {
        try {
          const parsed = JSON.parse(plain) as StoredAiVaultState;
          if (parsed && parsed.entries) {
            registerVaultSecrets(parsed);
            for (const k of getKeys(opts.uid, csId)) store.set(k, parsed);
            return parsed;
          }
        } catch {
          // ignore malformed cookie
        }
      }
    }
  }

  if (opts.uid) {
    const idToken = opts.fbIdToken || (await resolveFirebaseIdTokenForUid(opts.uid));
    if (idToken) {
      const sealed = await loadSealedCustomRecordFromFirestoreRest(opts.uid, 'byok_ai_config', idToken);
      if (sealed) {
        const plain = unsealSecretString(sealed);
        if (plain) {
          try {
            const parsed = JSON.parse(plain) as StoredAiVaultState;
            if (parsed && parsed.entries) {
              registerVaultSecrets(parsed);
              for (const k of getKeys(opts.uid, csId)) store.set(k, parsed);
              return parsed;
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }

  return { activeProvider: 'gemini', entries: {} };
}

export async function persistAiVaultAsync(
  vault: StoredAiVaultState,
  opts: { req?: Request; res?: Response; uid?: string; fbIdToken?: string | null; clientSessionId?: string },
): Promise<void> {
  registerVaultSecrets(vault);
  const csId = opts.clientSessionId || (opts.req ? resolveOrIssueClientSessionId(opts.req) : undefined);
  for (const k of getKeys(opts.uid, csId)) {
    store.set(k, vault);
  }
  const sealed = sealSecretString(JSON.stringify(vault));
  if (opts.req && opts.res) {
    opts.res.cookie(BYOK_COOKIE, sealed, getCookieBaseOptions(opts.req));
  }
  if (opts.uid) {
    const idToken = opts.fbIdToken || (await resolveFirebaseIdTokenForUid(opts.uid));
    if (idToken) {
      await saveSealedCustomRecordToFirestoreRest(opts.uid, 'byok_ai_config', '__byok_config', sealed, idToken);
    }
  }
}

export function buildPublicAiProvidersStatus(vault: StoredAiVaultState): AiProvidersStatus {
  const platformGeminiAvailable = Boolean(process.env.GEMINI_API_KEY?.trim());
  const providers: Record<AiProviderId, AiProviderPublicConfig> = {
    gemini: {
      provider: 'gemini',
      label: PROVIDER_DEFAULTS.gemini.label,
      configured: Boolean(vault.entries.gemini?.apiKey) || platformGeminiAvailable,
      isDefaultPlatform: !vault.entries.gemini?.apiKey && platformGeminiAvailable,
      model: vault.entries.gemini?.model || (vault.entries.gemini?.apiKey ? 'gemini-2.5-flash' : 'gemini-4-hydrogen'),
      ...(vault.entries.gemini?.apiKey ? { keyHint: makeKeyHint(vault.entries.gemini.apiKey) } : {}),
      ...(vault.entries.gemini?.verifiedAt ? { verifiedAt: vault.entries.gemini.verifiedAt } : {}),
      ...(vault.entries.gemini?.error ? { error: vault.entries.gemini.error } : {}),
    },
    openai: {
      provider: 'openai',
      label: PROVIDER_DEFAULTS.openai.label,
      configured: Boolean(vault.entries.openai?.apiKey),
      baseUrl: PROVIDER_DEFAULTS.openai.defaultBaseUrl,
      model: vault.entries.openai?.model || PROVIDER_DEFAULTS.openai.defaultModel,
      ...(vault.entries.openai?.apiKey ? { keyHint: makeKeyHint(vault.entries.openai.apiKey) } : {}),
      ...(vault.entries.openai?.verifiedAt ? { verifiedAt: vault.entries.openai.verifiedAt } : {}),
      ...(vault.entries.openai?.error ? { error: vault.entries.openai.error } : {}),
    },
    claude: {
      provider: 'claude',
      label: PROVIDER_DEFAULTS.claude.label,
      configured: Boolean(vault.entries.claude?.apiKey),
      baseUrl: PROVIDER_DEFAULTS.claude.defaultBaseUrl,
      model: vault.entries.claude?.model || PROVIDER_DEFAULTS.claude.defaultModel,
      ...(vault.entries.claude?.apiKey ? { keyHint: makeKeyHint(vault.entries.claude.apiKey) } : {}),
      ...(vault.entries.claude?.verifiedAt ? { verifiedAt: vault.entries.claude.verifiedAt } : {}),
      ...(vault.entries.claude?.error ? { error: vault.entries.claude.error } : {}),
    },
    custom: {
      provider: 'custom',
      label: vault.entries.custom?.label || PROVIDER_DEFAULTS.custom.label,
      configured: Boolean(vault.entries.custom?.apiKey && vault.entries.custom?.baseUrl),
      baseUrl: vault.entries.custom?.baseUrl || '',
      model: vault.entries.custom?.model || PROVIDER_DEFAULTS.custom.defaultModel,
      ...(vault.entries.custom?.apiKey ? { keyHint: makeKeyHint(vault.entries.custom.apiKey) } : {}),
      ...(vault.entries.custom?.verifiedAt ? { verifiedAt: vault.entries.custom.verifiedAt } : {}),
      ...(vault.entries.custom?.error ? { error: vault.entries.custom.error } : {}),
    },
  };

  const active = providers[vault.activeProvider]?.configured
    ? vault.activeProvider
    : platformGeminiAvailable
      ? 'gemini'
      : vault.activeProvider;

  return {
    activeProvider: active,
    activeModel: providers[active].model,
    providers,
  };
}

export function validateCustomEndpointBaseUrl(rawUrl: string): { ok: true; cleanUrl: string } | { ok: false; error: string } {
  const check = validatePublicHttpUrl(rawUrl, { requireHttps: true });
  if (!check.ok) {
    return { ok: false, error: check.error.message };
  }
  return { ok: true, cleanUrl: check.url.toString().replace(/\/+$/, '') };
}

export async function testAiProviderConnection(entry: {
  provider: AiProviderId;
  apiKey: string;
  model: string;
  baseUrl?: string;
}): Promise<{ ok: boolean; latencyMs: number; message: string }> {
  const startedAt = Date.now();
  const cleanKey = entry.apiKey.trim();
  if (!cleanKey) {
    return { ok: false, latencyMs: 0, message: 'API key is required.' };
  }

  try {
    if (entry.provider === 'gemini') {
      const ai = new GoogleGenAI({ apiKey: cleanKey });
      const res = await ai.models.generateContent({
        model: entry.model || 'gemini-2.5-flash',
        contents: 'Reply with OK.',
      });
      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        message: `Connected to Gemini (${entry.model}): "${(res.text || 'OK').trim().slice(0, 40)}"`,
      };
    }

    if (entry.provider === 'claude') {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': cleanKey,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: entry.model || PROVIDER_DEFAULTS.claude.defaultModel,
          max_tokens: 16,
          messages: [{ role: 'user', content: 'Reply with OK.' }],
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: { message?: string }; model?: string };
      if (!res.ok) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          message: json.error?.message || `Anthropic rejected key/model (HTTP ${res.status})`,
        };
      }
      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        message: `Connected to Anthropic (${json.model || entry.model})`,
      };
    }

    // OpenAI or Custom OpenAI-compatible
    let baseUrl = PROVIDER_DEFAULTS.openai.defaultBaseUrl!;
    if (entry.provider === 'custom') {
      const valid = validateCustomEndpointBaseUrl(entry.baseUrl || '');
      if (!valid.ok) {
        return { ok: false, latencyMs: Date.now() - startedAt, message: valid.error };
      }
      baseUrl = valid.cleanUrl;
    }

    const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cleanKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: entry.model || PROVIDER_DEFAULTS[entry.provider].defaultModel,
        max_tokens: 12,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
      }),
    });
    const json = (await res.json().catch(() => ({}))) as {
      error?: { message?: string };
      model?: string;
    };
    if (!res.ok) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        message: json.error?.message || `Endpoint rejected request (HTTP ${res.status})`,
      };
    }
    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      message: `Connected to ${entry.provider === 'openai' ? 'OpenAI' : baseUrl} (${json.model || entry.model})`,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      message: err instanceof Error ? err.message : 'Connection failed',
    };
  }
}

// ============================================================================
// Unified Multi-Provider Tool-Calling Turn Execution
// ============================================================================

export function normalizeSchemaForJsonSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object') {
    return { type: 'object', properties: {} };
  }
  const obj = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'type' && typeof v === 'string') {
      out.type = v.toLowerCase();
    } else if (k === 'properties' && v && typeof v === 'object') {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        props[pk] = normalizeSchemaForJsonSchema(pv);
      }
      out.properties = props;
    } else if (k === 'items' && v && typeof v === 'object') {
      out.items = normalizeSchemaForJsonSchema(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export interface UnifiedMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>;
}

export interface UnifiedModelStepResult {
  text: string;
  toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
}

export async function runExternalProviderStep(params: {
  provider: 'openai' | 'claude' | 'custom';
  apiKey: string;
  model: string;
  baseUrl?: string;
  systemInstruction: string;
  messages: UnifiedMessage[];
  functionDeclarations: FunctionDeclaration[];
  onDelta: (delta: string, accumulated: string) => void;
  abortSignal?: AbortSignal;
}): Promise<UnifiedModelStepResult> {
  if (params.provider === 'claude') {
    const anthropicTools = params.functionDeclarations.map((fn) => ({
      name: fn.name,
      description: fn.description || '',
      input_schema: normalizeSchemaForJsonSchema(fn.parameters),
    }));

    const claudeMessages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [];
    for (const m of params.messages) {
      if (m.role === 'user') {
        claudeMessages.push({ role: 'user', content: m.content });
      } else if (m.role === 'assistant') {
        const blocks: Array<Record<string, unknown>> = [];
        if (m.content) blocks.push({ type: 'text', text: m.content });
        for (const tc of m.toolCalls ?? []) {
          blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args });
        }
        claudeMessages.push({ role: 'assistant', content: blocks.length ? blocks : m.content });
      } else if (m.role === 'tool') {
        const block = {
          type: 'tool_result',
          tool_use_id: m.toolCallId || 'tool_call',
          content: m.content,
        };
        const prev = claudeMessages[claudeMessages.length - 1];
        if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
          (prev.content as unknown[]).push(block);
        } else {
          claudeMessages.push({ role: 'user', content: [block] });
        }
      }
    }

    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: params.abortSignal,
      headers: {
        'x-api-key': params.apiKey,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: params.model,
        max_tokens: 4096,
        system: params.systemInstruction,
        messages: claudeMessages,
        ...(anthropicTools.length > 0 ? { tools: anthropicTools } : {}),
      }),
    });
    const json = (await res.json().catch(() => ({}))) as {
      content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
      error?: { message?: string };
    };
    if (!res.ok) {
      throw new Error(json.error?.message || `Anthropic API error (HTTP ${res.status})`);
    }
    let text = '';
    const toolCalls: UnifiedModelStepResult['toolCalls'] = [];
    for (const block of json.content ?? []) {
      if (block.type === 'text' && block.text) {
        text += block.text;
      } else if (block.type === 'tool_use' && block.name) {
        toolCalls.push({
          id: block.id || `claude_${Date.now()}`,
          name: block.name,
          args: block.input ?? {},
        });
      }
    }
    if (text) params.onDelta(text, text);
    return { text, toolCalls };
  }

  // OpenAI or Custom OpenAI-compatible
  let baseUrl = PROVIDER_DEFAULTS.openai.defaultBaseUrl!;
  if (params.provider === 'custom') {
    const valid = validateCustomEndpointBaseUrl(params.baseUrl || '');
    if (!valid.ok) throw new Error(valid.error);
    baseUrl = valid.cleanUrl;
  }
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;

  const openaiTools = params.functionDeclarations.map((fn) => ({
    type: 'function',
    function: {
      name: fn.name,
      description: fn.description || '',
      parameters: normalizeSchemaForJsonSchema(fn.parameters),
    },
  }));

  const oaiMessages: Array<Record<string, unknown>> = [
    { role: 'system', content: params.systemInstruction },
  ];
  for (const m of params.messages) {
    if (m.role === 'user') {
      oaiMessages.push({ role: 'user', content: m.content });
    } else if (m.role === 'assistant') {
      oaiMessages.push({
        role: 'assistant',
        content: m.content || null,
        ...(m.toolCalls && m.toolCalls.length > 0
          ? {
              tool_calls: m.toolCalls.map((tc) => ({
                id: tc.id,
                type: 'function',
                function: { name: tc.name, arguments: JSON.stringify(tc.args) },
              })),
            }
          : {}),
      });
    } else if (m.role === 'tool') {
      oaiMessages.push({
        role: 'tool',
        tool_call_id: m.toolCallId || 'call_0',
        content: m.content,
      });
    }
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    signal: params.abortSignal,
    headers: {
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: params.model,
      messages: oaiMessages,
      ...(openaiTools.length > 0 ? { tools: openaiTools, tool_choice: 'auto' } : {}),
    }),
  });
  const json = (await res.json().catch(() => ({}))) as {
    choices?: Array<{
      message?: {
        content?: string | null;
        tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
      };
    }>;
    error?: { message?: string };
  };
  if (!res.ok) {
    throw new Error(json.error?.message || `AI endpoint error (HTTP ${res.status})`);
  }
  const msg = json.choices?.[0]?.message;
  const text = msg?.content || '';
  if (text) params.onDelta(text, text);

  const toolCalls: UnifiedModelStepResult['toolCalls'] = [];
  for (const tc of msg?.tool_calls ?? []) {
    if (!tc.function?.name) continue;
    let parsedArgs: Record<string, unknown> = {};
    try {
      parsedArgs = tc.function.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {};
    } catch {
      parsedArgs = {};
    }
    toolCalls.push({
      id: tc.id || `oai_${Date.now()}_${toolCalls.length}`,
      name: tc.function.name,
      args: parsedArgs,
    });
  }
  return { text, toolCalls };
}
