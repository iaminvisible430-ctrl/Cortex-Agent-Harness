import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentPresetId, MemoryEntry, PermissionPreset, SessionState } from '../../shared/types.ts';
import { createEmptyWorkspace } from './presets.ts';

const sessions = new Map<string, SessionState>();
const globalMemory = new Map<string, MemoryEntry>();
const MEMORY_FILE_PATH = path.join('/tmp', 'cortex-global-memory.json');
const SESSIONS_DISK_PATH = path.join('/tmp', 'cortex-sessions-disk.json');

function loadSessionsFromDisk(): void {
  try {
    if (fs.existsSync(SESSIONS_DISK_PATH)) {
      const raw = fs.readFileSync(SESSIONS_DISK_PATH, 'utf8');
      const parsed = JSON.parse(raw) as SessionState[];
      if (Array.isArray(parsed)) {
        for (const s of parsed) {
          if (s?.id) {
            sessions.set(s.id, {
              ...s,
              checkpoints: s.checkpoints ?? [],
              messages: Array.isArray(s.messages) ? s.messages : [],
              files: s.files && typeof s.files === 'object' ? s.files : createEmptyWorkspace(),
            });
          }
        }
      }
    }
  } catch {
    // Ignore ephemeral disk errors
  }
}

function persistSessionsToDisk(): void {
  try {
    const list = [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 100);
    fs.writeFileSync(SESSIONS_DISK_PATH, JSON.stringify(list, null, 2), 'utf8');
  } catch {
    // Ignore read-only environments
  }
}

function loadGlobalMemoryFromDisk(): void {
  try {
    if (fs.existsSync(MEMORY_FILE_PATH)) {
      const raw = fs.readFileSync(MEMORY_FILE_PATH, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, MemoryEntry>;
      for (const [key, entry] of Object.entries(parsed)) {
        if (entry && typeof entry.value === 'string') {
          globalMemory.set(key, entry);
        }
      }
    }
  } catch {
    // Ignore ephemeral disk unavailability
  }
}

function persistGlobalMemoryToDisk(): void {
  try {
    const record = Object.fromEntries(globalMemory.entries());
    fs.writeFileSync(MEMORY_FILE_PATH, JSON.stringify(record, null, 2), 'utf8');
  } catch {
    // Ignore read-only filesystem environments
  }
}

loadSessionsFromDisk();
loadGlobalMemoryFromDisk();

export function getGlobalMemory(): Record<string, MemoryEntry> {
  return Object.fromEntries(globalMemory.entries());
}

export function hydrateGlobalMemory(incoming?: Record<string, MemoryEntry>): void {
  if (!incoming) return;
  for (const [key, entry] of Object.entries(incoming)) {
    if (!entry || typeof entry.value !== 'string') continue;
    const existing = globalMemory.get(key);
    if (!existing || entry.updatedAt > existing.updatedAt) {
      globalMemory.set(key, {
        key,
        value: entry.value,
        scope: 'global',
        pinned: entry.pinned ?? true,
        updatedAt: entry.updatedAt || Date.now(),
      });
    }
  }
  persistGlobalMemoryToDisk();
}

export function setGlobalMemoryEntry(key: string, value: string, pinned = true): Record<string, MemoryEntry> {
  const cleanKey = key.trim();
  globalMemory.set(cleanKey, {
    key: cleanKey,
    value: value.trim(),
    scope: 'global',
    pinned,
    updatedAt: Date.now(),
  });
  persistGlobalMemoryToDisk();
  return getGlobalMemory();
}

export function deleteGlobalMemoryEntry(key: string): Record<string, MemoryEntry> {
  globalMemory.delete(key.trim());
  persistGlobalMemoryToDisk();
  return getGlobalMemory();
}

export function createSessionRecord(options?: {
  id?: string;
  title?: string;
  presetId?: AgentPresetId;
  permissionPreset?: PermissionPreset;
}): SessionState {
  const now = Date.now();
  const id = options?.id || `ctx_${randomUUID().slice(0, 8)}`;
  const session: SessionState = {
    id,
    title: options?.title || 'New chat',
    presetId: options?.presetId || 'standard',
    permissionPreset: options?.permissionPreset || 'auto',
    model: 'gemini-4-hydrogen',
    createdAt: now,
    updatedAt: now,
    messages: [],
    files: createEmptyWorkspace(),
    checkpoints: [],
    todos: [],
    plan: {
      active: false,
      title: '',
      summary: '',
      steps: [],
      approved: false,
      updatedAt: now,
    },
    memory: {},
    customPlugins: [],
    plugins: [],
    trajectory: [],
    lastPromptAssembly: null,
    disabledTools: [],
  };
  sessions.set(id, session);
  persistSessionsToDisk();
  return session;
}

export function getSession(id: string): SessionState | undefined {
  return sessions.get(id);
}

export function upsertSession(session: SessionState): SessionState {
  session.updatedAt = Date.now();
  sessions.set(session.id, session);
  persistSessionsToDisk();
  return session;
}

export function listSessions(): SessionState[] {
  if (sessions.size === 0) {
    createSessionRecord({
      id: 'ctx_default',
      title: 'New chat',
      presetId: 'standard',
      permissionPreset: 'auto',
    });
  }
  return [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function deleteSession(id: string): boolean {
  const ok = sessions.delete(id);
  if (ok) persistSessionsToDisk();
  return ok;
}
