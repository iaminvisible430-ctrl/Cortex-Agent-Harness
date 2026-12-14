import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

interface GlobalSecretHolder {
  sharedSigningSecret?: Buffer;
}

const KEY_FILE_PATH = path.join('/tmp', 'cortex-shared-signing.key');

const g = globalThis as unknown as { __cortexSharedSecretHolder?: GlobalSecretHolder };
if (!g.__cortexSharedSecretHolder) {
  g.__cortexSharedSecretHolder = {};
}
const holder = g.__cortexSharedSecretHolder;

/**
 * Returns a deterministic 32-byte HMAC/encryption key shared across all server modules
 * (backend-mcp, oauth, consent-pages, preview tokens).
 * Prefers MCP_SIGNING_SECRET env var for cross-instance permanence on Vercel serverless,
 * with a cached /tmp key fallback when unset.
 */
export function getSharedSigningSecret(): Buffer {
  const envSecret =
    process.env.MCP_SIGNING_SECRET?.trim() ||
    process.env.CORTEX_SIGNING_SECRET?.trim() ||
    process.env.AUTH_SECRET?.trim() ||
    process.env.SESSION_SECRET?.trim();
  if (envSecret) {
    return createHash('sha256').update(envSecret, 'utf8').digest();
  }
  if (holder.sharedSigningSecret) {
    return holder.sharedSigningSecret;
  }
  try {
    if (fs.existsSync(KEY_FILE_PATH)) {
      const hex = fs.readFileSync(KEY_FILE_PATH, 'utf8').trim();
      if (/^[a-f0-9]{64}$/i.test(hex)) {
        holder.sharedSigningSecret = Buffer.from(hex, 'hex');
        return holder.sharedSigningSecret;
      }
    }
  } catch {
    // Ignore ephemeral filesystem read errors
  }
  const generated = randomBytes(32);
  holder.sharedSigningSecret = generated;
  try {
    fs.writeFileSync(KEY_FILE_PATH, generated.toString('hex'), { mode: 0o600 });
  } catch {
    // Ignore read-only environments
  }
  return generated;
}

export function isPersistentSigningSecretConfigured(): boolean {
  return Boolean(
    process.env.MCP_SIGNING_SECRET?.trim() ||
      process.env.CORTEX_SIGNING_SECRET?.trim() ||
      process.env.AUTH_SECRET?.trim() ||
      process.env.SESSION_SECRET?.trim(),
  );
}
