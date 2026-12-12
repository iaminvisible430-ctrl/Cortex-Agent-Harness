import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import * as esbuild from 'esbuild';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
let ts: any = null;
try {
  ts = require('typescript');
} catch {
  ts = null;
}
import type { AccountApp, WorkspaceFile } from '../../../shared/types.ts';
import { bundleWorkspacePreview, verifyWorkspaceBundle } from '../../harness/preview-bundler.ts';
import {
  coreState,
  incMetric,
  isSensitiveSecretFile,
  makeErrorObject,
  normalizeSafeWorkspacePath,
  recordAuditEvent,
  validatePublicHttpUrl,
  type ProjectMemoryContext,
  type ProjectSnapshot,
} from './contracts.ts';
import { scanEnvRequirements } from './env-intel.ts';
import { inspectProjectIntelligence } from './framework-intel.ts';

// ============================================================================
// Project Studio Helpers: Snapshots, Unified Diffs, Tree, Search, Export
// ============================================================================

export function createProjectSnapshotRecord(
  app: AccountApp,
  label = 'Manual Snapshot',
): ProjectSnapshot {
  const cloned: Record<string, { path: string; content: string; language: string; updatedAt: number }> = {};
  for (const [k, v] of Object.entries(app.files)) {
    cloned[k] = { path: v.path, content: v.content, language: v.language, updatedAt: v.updatedAt };
  }
  const snap: ProjectSnapshot = {
    snapshot_id: `snap_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
    project_id: app.id,
    label,
    created_at: Date.now(),
    file_count: Object.keys(cloned).length,
    files: cloned,
  };
  const list = coreState.snapshots.get(app.id) ?? [];
  coreState.snapshots.set(app.id, [snap, ...list].slice(0, 20));
  return snap;
}

export function compareSnapshotsOrCurrent(
  app: AccountApp,
  snapshotId?: string,
) {
  const list = coreState.snapshots.get(app.id) ?? [];
  const base = snapshotId ? list.find((s) => s.snapshot_id === snapshotId) : list[0];
  if (!base) {
    return { has_snapshot: false, added: [] as string[], modified: [] as string[], removed: [] as string[] };
  }
  const curKeys = new Set(Object.keys(app.files));
  const baseKeys = new Set(Object.keys(base.files));
  const added = [...curKeys].filter((k) => !baseKeys.has(k)).sort();
  const removed = [...baseKeys].filter((k) => !curKeys.has(k)).sort();
  const modified = [...curKeys]
    .filter((k) => baseKeys.has(k) && app.files[k].content !== base.files[k].content)
    .sort();
  return {
    has_snapshot: true,
    snapshot_id: base.snapshot_id,
    snapshot_label: base.label,
    created_at: base.created_at,
    added,
    modified,
    removed,
  };
}

export function applySearchReplaceOrUnifiedPatch(
  originalContent: string,
  patchText: string,
): { ok: true; nextContent: string; hunksApplied: number } | { ok: false; error: string } {
  const lines = patchText.split('\n');
  const hasUnifiedHunks = lines.some((l) => l.startsWith('@@'));
  if (!hasUnifiedHunks) {
    return {
      ok: false,
      error: 'Patch must include unified diff hunks starting with "@@ -a,b +c,d @@".',
    };
  }

  const origLines = originalContent.split('\n');
  let cursor = 0;
  const resultLines: string[] = [];
  let hunksApplied = 0;
  let i = 0;

  while (i < lines.length && !lines[i].startsWith('@@')) i++;

  while (i < lines.length) {
    const header = lines[i];
    const m = header.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
    if (!m) {
      i++;
      continue;
    }
    const oldStart = Math.max(1, Number(m[1])) - 1;
    while (cursor < oldStart && cursor < origLines.length) {
      resultLines.push(origLines[cursor++]);
    }
    i++;
    while (i < lines.length && !lines[i].startsWith('@@') && !lines[i].startsWith('diff --git')) {
      const line = lines[i];
      if (line.startsWith('\\ No newline')) {
        i++;
        continue;
      }
      if (line.startsWith(' ')) {
        const expected = line.slice(1);
        if (origLines[cursor] !== expected) {
          return {
            ok: false,
            error: `Context mismatch at line ${cursor + 1}: expected "${expected}", found "${origLines[cursor] ?? '<EOF>'}"`,
          };
        }
        resultLines.push(origLines[cursor++]);
      } else if (line.startsWith('-')) {
        const expected = line.slice(1);
        if (origLines[cursor] !== expected) {
          return {
            ok: false,
            error: `Deletion mismatch at line ${cursor + 1}: expected "${expected}", found "${origLines[cursor] ?? '<EOF>'}"`,
          };
        }
        cursor++;
      } else if (line.startsWith('+')) {
        resultLines.push(line.slice(1));
      }
      i++;
    }
    hunksApplied++;
  }

  while (cursor < origLines.length) {
    resultLines.push(origLines[cursor++]);
  }
  return { ok: true, nextContent: resultLines.join('\n'), hunksApplied };
}

export function buildProjectTree(files: Record<string, WorkspaceFile>) {
  const dirs = new Set<string>();
  const items: Array<{ path: string; language: string; bytes: number; lines: number }> = [];
  for (const file of Object.values(files).sort((a, b) => a.path.localeCompare(b.path))) {
    const parts = file.path.split('/');
    for (let idx = 1; idx < parts.length; idx++) {
      dirs.add(parts.slice(0, idx).join('/'));
    }
    items.push({
      path: file.path,
      language: file.language,
      bytes: Buffer.byteLength(file.content, 'utf8'),
      lines: file.content ? file.content.split('\n').length : 0,
    });
  }
  return { directories: [...dirs].sort(), files: items, total_files: items.length };
}

// ============================================================================
// Runtime Capabilities, Build, Typecheck, Linter & Test Execution
// ============================================================================

function probeBinary(bin: string): { available: boolean; version: string | null } {
  try {
    const out = execSync(`${bin} --version`, { timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString('utf8')
      .trim()
      .split('\n')[0];
    return { available: true, version: out || null };
  } catch {
    return { available: false, version: null };
  }
}

export function resolvePlaywrightChromium(): {
  available: boolean;
  executablePath: string | null;
  wsEndpoint: string | null;
  mode: 'local_binary' | 'remote_ws' | 'none';
} {
  const ws = process.env.PLAYWRIGHT_WS_ENDPOINT || process.env.BROWSERLESS_WS_ENDPOINT || null;
  if (ws && ws.startsWith('ws')) {
    return { available: true, executablePath: null, wsEndpoint: ws, mode: 'remote_ws' };
  }

  const envPath =
    process.env.CHROMIUM_PATH ||
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
    process.env.CHROME_BIN ||
    null;
  if (envPath && fs.existsSync(envPath)) {
    return { available: true, executablePath: envPath, wsEndpoint: null, mode: 'local_binary' };
  }

  const directCandidates = [
    '/ms-playwright/chromium-1259/chrome-linux64/chrome',
    '/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell',
    '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ];

  for (const c of directCandidates) {
    if (fs.existsSync(c)) {
      return { available: true, executablePath: c, wsEndpoint: null, mode: 'local_binary' };
    }
  }

  // Dynamic search in /ms-playwright
  try {
    if (fs.existsSync('/ms-playwright')) {
      const dirs = fs.readdirSync('/ms-playwright');
      for (const d of dirs) {
        const p1 = path.join('/ms-playwright', d, 'chrome-linux64', 'chrome');
        if (fs.existsSync(p1)) return { available: true, executablePath: p1, wsEndpoint: null, mode: 'local_binary' };
        const p2 = path.join('/ms-playwright', d, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
        if (fs.existsSync(p2)) return { available: true, executablePath: p2, wsEndpoint: null, mode: 'local_binary' };
      }
    }
  } catch {
    // Ignore FS errors
  }

  // Dynamic search in ~/.cache/ms-playwright
  try {
    const homeCache = path.join(process.env.HOME || '/root', '.cache', 'ms-playwright');
    if (fs.existsSync(homeCache)) {
      const dirs = fs.readdirSync(homeCache);
      for (const d of dirs) {
        const p1 = path.join(homeCache, d, 'chrome-linux64', 'chrome');
        if (fs.existsSync(p1)) return { available: true, executablePath: p1, wsEndpoint: null, mode: 'local_binary' };
        const p2 = path.join(homeCache, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
        if (fs.existsSync(p2)) return { available: true, executablePath: p2, wsEndpoint: null, mode: 'local_binary' };
      }
    }
  } catch {
    // Ignore FS errors
  }

  return { available: false, executablePath: null, wsEndpoint: null, mode: 'none' };
}

export function discoverRuntimeCapabilities() {
  const pw = resolvePlaywrightChromium();
  const npmProbe = probeBinary('npm');
  const gitProbe = probeBinary('git');

  return {
    node_version: process.version,
    serverless_vercel: Boolean(process.env.VERCEL),
    in_process_bundler: { name: 'esbuild', available: true, version: esbuild.version },
    in_process_typechecker: {
      name: 'typescript',
      available: true,
      version: ts?.version ?? `esbuild-${esbuild.version}`,
    },
    virtual_posix_sandbox: { available: true, timeout_ms: 3000 },
    binaries: {
      npm: npmProbe,
      git: gitProbe,
      playwright_chromium: {
        available: pw.available,
        mode: pw.mode,
        executable_path: pw.executablePath,
        ws_endpoint: pw.wsEndpoint,
        reason: pw.available
          ? null
          : 'Playwright/Chromium binary not detected. Supply CHROMIUM_PATH or remote PLAYWRIGHT_WS_ENDPOINT.',
      },
    },
  };
}

export async function runProjectBuildCheck(app: AccountApp) {
  const startedAt = Date.now();
  const report = inspectProjectIntelligence(app);
  const diagnostics: Array<{
    file: string;
    line?: number;
    code?: string;
    status: 'ok' | 'error';
    message?: string;
  }> = [];

  for (const file of Object.values(app.files)) {
    if (!/\.(ts|tsx|js|jsx|mjs|css|json)$/i.test(file.path)) continue;
    if (file.path.endsWith('.json')) {
      try {
        JSON.parse(file.content);
        diagnostics.push({ file: file.path, status: 'ok' });
      } catch (err) {
        diagnostics.push({
          file: file.path,
          code: 'INVALID_JSON',
          status: 'error',
          message: err instanceof Error ? err.message : 'Invalid JSON',
        });
      }
      continue;
    }
    const loader: esbuild.Loader = file.path.endsWith('.tsx')
      ? 'tsx'
      : file.path.endsWith('.ts')
        ? 'ts'
        : file.path.endsWith('.jsx')
          ? 'jsx'
          : file.path.endsWith('.css')
            ? 'css'
            : 'js';
    try {
      await esbuild.transform(file.content, { loader, format: 'esm', target: 'es2022' });
      diagnostics.push({ file: file.path, status: 'ok' });
    } catch (err) {
      const failure = err as Partial<esbuild.TransformFailure>;
      const firstLoc = failure.errors?.[0]?.location;
      diagnostics.push({
        file: file.path,
        ...(firstLoc?.line ? { line: firstLoc.line } : {}),
        code: 'SYNTAX_ERROR',
        status: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let previewBundleBytes = 0;
  try {
    const bundleVerification = await verifyWorkspaceBundle(app.files);
    for (const bErr of bundleVerification.errors) {
      diagnostics.push({
        file: bErr.file,
        ...(bErr.line ? { line: bErr.line } : {}),
        code: bErr.code,
        status: 'error',
        message: bErr.message,
      });
    }
    if (bundleVerification.ok) {
      const html = await bundleWorkspacePreview(app.files);
      previewBundleBytes = Math.max(bundleVerification.previewBytes, Buffer.byteLength(html, 'utf8'));
    }
  } catch (err) {
    diagnostics.push({
      file: app.entryFile || 'index.html',
      code: 'BUILD_ERROR',
      status: 'error',
      message: err instanceof Error ? err.message : 'Bundle preview failed',
    });
  }

  const errors = diagnostics.filter((d) => d.status === 'error');
  const durationMs = Date.now() - startedAt;
  incMetric('build_duration_ms', durationMs);
  if (errors.length > 0) incMetric('build_failures_total', 1);

  return {
    ok: errors.length === 0,
    framework: report.framework,
    duration_ms: durationMs,
    checked_files: diagnostics.filter((d) => d.status === 'ok').length + new Set(errors.map((e) => e.file)).size,
    error_count: errors.length,
    errors,
    artifacts: errors.length === 0
      ? [
          {
            name: 'preview-bundle.html',
            bytes: previewBundleBytes,
            output_directory: report.output_directory || '.',
          },
        ]
      : [],
  };
}

function stripTsCommentsPreservingLines(src: string): string {
  // Replace block comments with spaces/newlines to preserve line numbers cleanly
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function resolveTypecheckModulePath(
  files: Record<string, WorkspaceFile>,
  importerPath: string,
  specifier: string,
): { isLocal: boolean; target?: WorkspaceFile } {
  const resolveDots = (raw: string) => {
    const out: string[] = [];
    for (const seg of raw.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') out.pop();
      else out.push(seg);
    }
    return out.join('/');
  };

  let baseCandidate: string | null = null;
  if (specifier.startsWith('.') || specifier.startsWith('/')) {
    const dir = importerPath.includes('/') ? importerPath.slice(0, importerPath.lastIndexOf('/')) : '';
    const joined = specifier.startsWith('/') ? specifier.replace(/^\/+/, '') : dir ? `${dir}/${specifier}` : specifier;
    baseCandidate = resolveDots(joined);
  } else if (specifier.startsWith('@/')) {
    const rest = specifier.slice(2);
    baseCandidate = files[`src/${rest}`] || Object.keys(files).some((k) => k.startsWith(`src/${rest}.`) || k.startsWith(`src/${rest}/`))
      ? `src/${rest}`
      : rest;
  } else if (specifier.startsWith('~/')) {
    const rest = specifier.slice(2);
    baseCandidate = Object.keys(files).some((k) => k === `src/${rest}` || k.startsWith(`src/${rest}.`))
      ? `src/${rest}`
      : rest;
  } else {
    return { isLocal: false };
  }

  const candidates = [
    baseCandidate,
    `${baseCandidate}.ts`,
    `${baseCandidate}.tsx`,
    `${baseCandidate}.d.ts`,
    `${baseCandidate}.js`,
    `${baseCandidate}.jsx`,
    `${baseCandidate}.mjs`,
    `${baseCandidate}.json`,
    `${baseCandidate}.css`,
    `${baseCandidate}/index.ts`,
    `${baseCandidate}/index.tsx`,
    `${baseCandidate}/index.d.ts`,
    `${baseCandidate}/index.js`,
    `${baseCandidate}/index.jsx`,
  ];
  for (const c of candidates) {
    if (files[c]) return { isLocal: true, target: files[c] };
  }
  if (specifier.startsWith('@/')) {
    const rest = specifier.slice(2);
    for (const c of [rest, `${rest}.ts`, `${rest}.tsx`, `${rest}.d.ts`, `${rest}.js`, `${rest}.jsx`, `${rest}/index.ts`, `${rest}/index.tsx`]) {
      if (files[c]) return { isLocal: true, target: files[c] };
    }
  }
  return { isLocal: true, target: undefined };
}

function collectModuleExports(
  file: WorkspaceFile,
  files: Record<string, WorkspaceFile>,
  visited = new Set<string>(),
): { exports: Set<string>; hasDefault: boolean; opaque: boolean } {
  const exports = new Set<string>();
  let hasDefault = false;
  let opaque = false;
  if (visited.has(file.path)) return { exports, hasDefault, opaque: true };
  visited.add(file.path);

  if (file.path.endsWith('.json') || file.path.endsWith('.css')) {
    return { exports, hasDefault: true, opaque: true };
  }

  const clean = stripTsCommentsPreservingLines(file.content);

  // Check CommonJS / opaque dynamic exports
  if (/\bmodule\.exports\b|\bexports\./.test(clean)) {
    opaque = true;
  }

  if (/\bexport\s+default\b/.test(clean) || /\bexport\s*\{[^}]*\bdefault\b/.test(clean)) {
    hasDefault = true;
  }

  // Named declarations: export [async] function|const|let|var|class|type|interface|enum|abstract class Name
  const declRe = /\bexport\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|type|interface|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  for (const m of clean.matchAll(declRe)) {
    exports.add(m[1]);
  }

  // Destructured exports: export const { a, b: c } = ... or export const [x, y] = ...
  const objDestructRe = /\bexport\s+(?:const|let|var)\s*\{([^}]+)\}\s*=/g;
  for (const m of clean.matchAll(objDestructRe)) {
    for (const part of m[1].split(',')) {
      const tok = part.trim().split(':').pop()?.trim().split('=')[0]?.trim();
      if (tok && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(tok)) exports.add(tok);
    }
  }

  // export { a, b as c, type D } [from '...']
  const braceRe = /\bexport\s+(?:type\s+)?\{([^}]+)\}(?:\s*from\s*['"][^'"]+['"])?/g;
  for (const m of clean.matchAll(braceRe)) {
    for (const item of m[1].split(',')) {
      const cleaned = item.replace(/^\s*type\s+/, '').trim();
      if (!cleaned) continue;
      const asParts = cleaned.split(/\s+as\s+/);
      const exportedName = (asParts[1] ?? asParts[0]).trim();
      if (exportedName === 'default') hasDefault = true;
      else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(exportedName)) exports.add(exportedName);
    }
  }

  // export * [as ns] from '...'
  const starRe = /\bexport\s+\*(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?\s+from\s*['"]([^'"]+)['"]/g;
  for (const m of clean.matchAll(starRe)) {
    if (m[1]) {
      exports.add(m[1]);
      continue;
    }
    const dep = resolveTypecheckModulePath(files, file.path, m[2]);
    if (!dep.isLocal || !dep.target) {
      opaque = true;
    } else {
      const sub = collectModuleExports(dep.target, files, visited);
      if (sub.opaque) opaque = true;
      for (const s of sub.exports) exports.add(s);
    }
  }

  return { exports, hasDefault, opaque };
}

export function runTypecheckOnApp(app: AccountApp) {
  const tsFiles = Object.values(app.files).filter((f) => /\.(ts|tsx)$/i.test(f.path));
  if (tsFiles.length === 0) {
    return {
      checked_files: 0,
      error_count: 0,
      errors: [] as Array<{ file: string; line: number; message: string }>,
    };
  }

  const errors: Array<{ file: string; line: number; message: string }> = [];
  const seenErrors = new Set<string>();
  const pushErr = (file: string, line: number, message: string) => {
    const cleanFile = file.replace(/^\//, '');
    const key = `${cleanFile}:${line}:${message}`;
    if (!seenErrors.has(key)) {
      seenErrors.add(key);
      errors.push({ file: cleanFile, line: Math.max(1, line), message });
    }
  };

  // Legacy TypeScript Compiler JS API (available in TS 5/6, omitted in TS 7 native-preview)
  const scriptTargetEs2022 = ts?.ScriptTarget?.ES2022 ?? 99;
  const hasLegacyTsCompiler =
    ts?.ScriptTarget?.ES2022 !== undefined &&
    typeof ts?.createSourceFile === 'function' &&
    typeof ts?.createProgram === 'function' &&
    typeof ts?.flattenDiagnosticMessageText === 'function';

  if (hasLegacyTsCompiler) {
    const fileMap = new Map<string, string>();
    for (const f of tsFiles) {
      fileMap.set(`/${f.path}`, f.content);
    }

    const compilerOptions: Record<string, any> = {
      target: scriptTargetEs2022,
      module: ts?.ModuleKind?.ESNext ?? 99,
      jsx: ts?.JsxEmit?.ReactJSX ?? 4,
      moduleResolution: ts?.ModuleResolutionKind?.Bundler ?? 100,
      strict: false,
      noEmit: true,
      skipLibCheck: true,
    };

    for (const f of tsFiles) {
      const sf = ts.createSourceFile(f.path, f.content, scriptTargetEs2022, true);
      const syntaxDiags = (sf as unknown as { parseDiagnostics?: any[] }).parseDiagnostics ?? [];
      for (const d of syntaxDiags) {
        const pos = d.start !== undefined ? sf.getLineAndCharacterOfPosition(d.start) : { line: 0 };
        pushErr(f.path, pos.line + 1, ts.flattenDiagnosticMessageText(d.messageText, '\n'));
      }
    }

    const host: Record<string, any> = {
      getSourceFile: (fileName: string) => {
        const clean = fileName.startsWith('/') ? fileName : `/${fileName}`;
        const content = fileMap.get(clean);
        if (content === undefined) return undefined;
        return ts.createSourceFile(fileName, content, scriptTargetEs2022, true);
      },
      getDefaultLibFileName: () => 'lib.d.ts',
      writeFile: () => {},
      getCurrentDirectory: () => '/',
      getCanonicalFileName: (f: string) => f,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      fileExists: (f: string) => fileMap.has(f.startsWith('/') ? f : `/${f}`),
      readFile: (f: string) => fileMap.get(f.startsWith('/') ? f : `/${f}`),
    };

    const program = ts.createProgram(
      tsFiles.map((f) => `/${f.path}`),
      compilerOptions,
      host,
    );
    for (const d of program.getSyntacticDiagnostics()) {
      const pos = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : { line: 0 };
      pushErr(
        d.file?.fileName || 'unknown',
        pos.line + 1,
        ts.flattenDiagnosticMessageText(d.messageText, '\n'),
      );
    }
  } else {
    // Fast in-process TypeScript/TSX syntax verification via esbuild when TS JS API is absent (e.g. TypeScript 7.0+)
    for (const f of tsFiles) {
      try {
        esbuild.transformSync(f.content, {
          loader: f.path.toLowerCase().endsWith('.tsx') ? 'tsx' : 'ts',
          format: 'esm',
          target: 'es2022',
        });
      } catch (err) {
        const failure = err as Partial<esbuild.TransformFailure>;
        if (Array.isArray(failure.errors) && failure.errors.length > 0) {
          for (const e of failure.errors) {
            pushErr(f.path, e.location?.line ?? 1, e.text || 'TypeScript syntax error');
          }
        } else {
          pushErr(f.path, 1, err instanceof Error ? err.message : String(err));
        }
      }
    }
  }

  // Cross-file local module resolution & named/default export validation (TS2305 / TS2307 equivalent)
  const importRe = /^\s*import\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]\s*;?/gm;
  for (const f of tsFiles) {
    const clean = stripTsCommentsPreservingLines(f.content);
    importRe.lastIndex = 0;
    for (const m of clean.matchAll(importRe)) {
      const clause = (m[1] || '').trim();
      const specifier = (m[2] || '').trim();
      if (!specifier || !clause) continue;
      const lineNum = clean.slice(0, m.index ?? 0).split('\n').length;

      const resolved = resolveTypecheckModulePath(app.files, f.path, specifier);
      if (!resolved.isLocal) continue;
      if (!resolved.target) {
        pushErr(f.path, lineNum, `Cannot find module '${specifier}' or its corresponding type declarations.`);
        continue;
      }

      const targetInfo = collectModuleExports(resolved.target, app.files);
      if (targetInfo.opaque) continue;

      // Parse named imports `{ a, b as c, type Foo }`
      const braceMatch = clause.match(/\{([\s\S]*)\}/);
      if (braceMatch) {
        for (const item of braceMatch[1].split(',')) {
          const cleaned = item.replace(/^\s*type\s+/, '').trim();
          if (!cleaned) continue;
          const importedSym = cleaned.split(/\s+as\s+/)[0].trim();
          if (!importedSym) continue;
          if (importedSym === 'default') {
            if (!targetInfo.hasDefault) {
              pushErr(f.path, lineNum, `Module '"${specifier}"' has no default export.`);
            }
          } else if (!targetInfo.exports.has(importedSym)) {
            pushErr(f.path, lineNum, `Module '"${specifier}"' has no exported member '${importedSym}'.`);
          }
        }
      }

      // Check default import when written before `{` or alone (ignoring `* as ns`)
      const beforeBrace = braceMatch ? clause.slice(0, braceMatch.index).replace(/,\s*$/, '').trim() : clause;
      if (beforeBrace && !beforeBrace.startsWith('*') && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(beforeBrace)) {
        if (!targetInfo.hasDefault) {
          pushErr(f.path, lineNum, `Module '"${specifier}"' has no default export.`);
        }
      }
    }
  }

  return {
    engine: hasLegacyTsCompiler ? 'typescript-compiler-api' : 'esbuild-ts-analyzer',
    ts_version: ts?.version ?? null,
    checked_files: tsFiles.length,
    error_count: errors.length,
    errors: errors.slice(0, 60),
  };
}

export function runLinterOnApp(app: AccountApp) {
  const issues: Array<{ file: string; line: number; severity: 'warning' | 'error'; rule: string; message: string }> = [];
  for (const f of Object.values(app.files)) {
    if (!/\.(ts|tsx|js|jsx|html)$/i.test(f.path)) continue;
    const lines = f.content.split('\n');
    lines.forEach((line, idx) => {
      if (/\beval\s*\(/.test(line)) {
        issues.push({
          file: f.path,
          line: idx + 1,
          severity: 'warning',
          rule: 'no-eval',
          message: 'Avoid eval(); use structured expressions instead.',
        });
      }
      if (/dangerouslySetInnerHTML/.test(line)) {
        issues.push({
          file: f.path,
          line: idx + 1,
          severity: 'warning',
          rule: 'no-raw-html-injection',
          message: 'Ensure dangerouslySetInnerHTML input is strictly sanitized.',
        });
      }
      if (/TODO:|FIXME:/i.test(line)) {
        issues.push({
          file: f.path,
          line: idx + 1,
          severity: 'warning',
          rule: 'todo-comment',
          message: 'Unresolved TODO/FIXME marker.',
        });
      }
    });
  }
  return {
    ok: issues.filter((i) => i.severity === 'error').length === 0,
    issue_count: issues.length,
    issues: issues.slice(0, 50),
  };
}

export async function runTestsInApp(app: AccountApp) {
  const testFiles = Object.values(app.files).filter((f) => /\.(test|spec)\.(ts|js|tsx|jsx)$/i.test(f.path));
  if (testFiles.length === 0) {
    return {
      executed: 0,
      passed: 0,
      failed: 0,
      note: 'No *.test.* or *.spec.* files exist in project workspace.',
      results: [] as Array<{ file: string; status: 'passed' | 'failed'; output: string }>,
    };
  }

  const results: Array<{ file: string; status: 'passed' | 'failed'; output: string }> = [];
  for (const tf of testFiles) {
    try {
      const transformed = await esbuild.transform(tf.content, {
        loader: tf.path.endsWith('x') ? 'tsx' : 'ts',
        format: 'cjs',
        target: 'es2022',
      });
      const logs: string[] = [];
      const assertFn = (cond: unknown, msg = 'Assertion failed') => {
        if (!cond) throw new Error(msg);
      };
      const ctx = vm.createContext({
        console: { log: (...a: unknown[]) => logs.push(a.map(String).join(' ')) },
        assert: assertFn,
        expect: (val: unknown) => ({
          toBe: (exp: unknown) => {
            if (val !== exp) throw new Error(`Expected ${String(exp)} but got ${String(val)}`);
          },
          toEqual: (exp: unknown) => {
            if (JSON.stringify(val) !== JSON.stringify(exp)) {
              throw new Error(`Expected ${JSON.stringify(exp)} but got ${JSON.stringify(val)}`);
            }
          },
          toBeTruthy: () => {
            if (!val) throw new Error(`Expected truthy value, got ${String(val)}`);
          },
        }),
        test: (_name: string, fn: () => void) => fn(),
        it: (_name: string, fn: () => void) => fn(),
        describe: (_name: string, fn: () => void) => fn(),
        module: { exports: {} },
        exports: {},
      });
      new vm.Script(transformed.code).runInContext(ctx, { timeout: 2000 });
      results.push({ file: tf.path, status: 'passed', output: logs.join('\n') || 'OK' });
    } catch (err) {
      results.push({
        file: tf.path,
        status: 'failed',
        output: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    executed: results.length,
    passed: results.filter((r) => r.status === 'passed').length,
    failed: results.filter((r) => r.status === 'failed').length,
    results,
  };
}

// ============================================================================
// Security Audits, OSV.dev Dependency Scan & HTTP Page Inspection
// ============================================================================

const LEAK_RULES: Array<{ name: string; regex: RegExp; severity: 'critical' | 'high' | 'medium' }> = [
  { name: 'OpenAI API key', regex: /\bsk-(?:proj-)?[A-Za-z0-9_\-]{20,}\b/g, severity: 'critical' },
  { name: 'Anthropic API key', regex: /\bsk-ant-[A-Za-z0-9_\-]{16,}\b/g, severity: 'critical' },
  { name: 'Google AIza key', regex: /\bAIza[0-9A-Za-z\-_]{24,}\b/g, severity: 'high' },
  { name: 'GitHub PAT', regex: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, severity: 'critical' },
  { name: 'Vercel Token', regex: /\bvcp_[A-Za-z0-9_\-]{16,}\b/g, severity: 'critical' },
  { name: 'PEM Private Key', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g, severity: 'critical' },
  { name: 'DB URI w/ password', regex: /\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:[^@\s]+@/gi, severity: 'high' },
];

export function scanProjectForSecrets(app: AccountApp) {
  const findings: Array<{
    file: string;
    line: number;
    rule: string;
    severity: 'critical' | 'high' | 'medium';
    recommendation: string;
  }> = [];

  for (const file of Object.values(app.files)) {
    if (isSensitiveSecretFile(file.path)) {
      findings.push({
        file: file.path,
        line: 1,
        rule: 'sensitive_env_or_key_file',
        severity: 'high',
        recommendation: 'Remove sensitive file from repository workspace and store values in Cortex encrypted Env Vault.',
      });
    }
    const lines = file.content.split('\n');
    lines.forEach((line, idx) => {
      for (const rule of LEAK_RULES) {
        rule.regex.lastIndex = 0;
        if (rule.regex.test(line)) {
          findings.push({
            file: file.path,
            line: idx + 1,
            rule: rule.name,
            severity: rule.severity,
            recommendation: `Rotate exposed ${rule.name} immediately and move to private environment variable.`,
          });
        }
      }
    });
  }

  const envScan = scanEnvRequirements(app);
  return {
    clean: findings.length === 0 && envScan.warnings.length === 0,
    finding_count: findings.length,
    findings,
    env_warnings: envScan.warnings,
    gitignore_present: Boolean(app.files['.gitignore']),
    gitignore_ignores_env: Boolean(app.files['.gitignore']?.content.includes('.env')),
  };
}

export async function auditDependenciesViaOSV(app: AccountApp) {
  const pkgRaw = app.files['package.json']?.content;
  if (!pkgRaw) {
    return { scanned: 0, vulnerabilities: [] as Array<{ package: string; version: string; id: string; summary: string }>, note: 'No package.json present.' };
  }
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  try {
    pkg = JSON.parse(pkgRaw) as typeof pkg;
  } catch {
    throw new Error('Invalid JSON in package.json');
  }
  const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const entries = Object.entries(allDeps).slice(0, 40);
  if (entries.length === 0) {
    return { scanned: 0, vulnerabilities: [] };
  }

  const queries = entries.map(([name, ver]) => ({
    package: { name, ecosystem: 'npm' },
    version: ver.replace(/^[\^~>=<\s]+/, '').split(' ')[0] || '0.0.0',
  }));

  const res = await fetch('https://api.osv.dev/v1/querybatch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ queries }),
  });
  if (!res.ok) {
    throw new Error(`OSV.dev API error (HTTP ${res.status})`);
  }
  const json = (await res.json()) as {
    results?: Array<{ vulns?: Array<{ id?: string; summary?: string }> }>;
  };

  const vulnerabilities: Array<{ package: string; version: string; id: string; summary: string }> = [];
  (json.results ?? []).forEach((r, idx) => {
    for (const v of r.vulns ?? []) {
      vulnerabilities.push({
        package: entries[idx][0],
        version: queries[idx].version,
        id: v.id || 'OSV-UNKNOWN',
        summary: (v.summary || 'Known vulnerability').slice(0, 200),
      });
    }
  });

  return {
    source: 'osv.dev',
    scanned: entries.length,
    vulnerability_count: vulnerabilities.length,
    vulnerabilities,
  };
}

export async function inspectHttpPageQuality(rawUrl: string) {
  const check = validatePublicHttpUrl(rawUrl, { requireHttps: false });
  if (!check.ok) {
    return { ok: false, error: check.error };
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    const res = await fetch(check.url.toString(), {
      signal: controller.signal,
      redirect: 'follow',
      headers: { 'User-Agent': 'Cortex-QA-Inspector/2.0' },
    });
    const html = await res.text();
    const durationMs = Date.now() - startedAt;

    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const descMatch = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i);
    const ogTitleMatch = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i);
    const h1Count = (html.match(/<h1[\s>]/gi) ?? []).length;
    const viewportPresent = /<meta[^>]+name=["']viewport["']/i.test(html);
    const htmlLangPresent = /<html[^>]+lang=["'][^"']+["']/i.test(html);

    const imgTags = [...html.matchAll(/<img\b([^>]*)>/gi)];
    const imgsMissingAlt: string[] = [];
    const imgSrcs: string[] = [];
    for (const m of imgTags) {
      const attrs = m[1] || '';
      const srcM = attrs.match(/\bsrc=["']([^"']+)["']/i);
      if (srcM) imgSrcs.push(srcM[1]);
      if (!/\balt=["'][^"']*["']/i.test(attrs)) {
        imgsMissingAlt.push(srcM?.[1] || '<img>');
      }
    }

    const linkHrefs = [...html.matchAll(/<a\b[^>]*href=["']([^"'#]+)["']/gi)]
      .map((m) => m[1])
      .filter((h) => /^https?:\/\//i.test(h))
      .slice(0, 8);

    const brokenLinks: Array<{ url: string; status: number | string }> = [];
    for (const href of linkHrefs) {
      const c = validatePublicHttpUrl(href);
      if (!c.ok) continue;
      try {
        const lr = await fetch(c.url.toString(), { method: 'HEAD' });
        if (lr.status >= 400) brokenLinks.push({ url: href, status: lr.status });
      } catch (err) {
        brokenLinks.push({ url: href, status: err instanceof Error ? err.message : 'fetch_error' });
      }
    }

    return {
      ok: true,
      url: res.url || check.url.toString(),
      http_status: res.status,
      ttfb_ms: durationMs,
      html_bytes: Buffer.byteLength(html, 'utf8'),
      seo: {
        title: titleMatch?.[1]?.trim() || null,
        meta_description: descMatch?.[1]?.trim() || null,
        og_title: ogTitleMatch?.[1]?.trim() || null,
        h1_count: h1Count,
        viewport_meta: viewportPresent,
      },
      accessibility: {
        html_lang_present: htmlLangPresent,
        total_images: imgTags.length,
        images_missing_alt: imgsMissingAlt,
      },
      links_checked: linkHrefs.length,
      broken_links: brokenLinks,
    };
  } catch (err) {
    return {
      ok: false,
      error: makeErrorObject(
        'HTTP_QA_FAILED',
        err instanceof Error ? err.message : 'Failed to inspect URL',
        'runtime',
        { retryable: true },
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function getHeadlessBrowserBlockerError(toolName: string) {
  incMetric('browser_test_failures_total', 1);
  return makeErrorObject(
    'BROWSER_RUNTIME_UNAVAILABLE',
    `Tool "${toolName}" requires a headless Chromium/Playwright runtime, which is not installed in this Node.js / serverless environment.`,
    'runtime',
    {
      retryable: false,
      suggested_resolution:
        'Use inspect_page, check_broken_links, seo_audit, accessibility_audit, or verify_deployment_url for HTTP/HTML inspection without headless Chromium, or install playwright in a dedicated container runner.',
    },
  );
}

// ============================================================================
// AI Debugging & Repair Helpers
// ============================================================================

export function diagnoseErrorInApp(app: AccountApp, errorText: string) {
  const cleanErr = errorText.trim();
  const stackMatches = [...cleanErr.matchAll(/([A-Za-z0-9_./-]+\.(?:tsx?|jsx?|css|json|html)):(\d+)/g)];
  const matchedLocations: Array<{ file: string; line: number; snippet: string }> = [];

  for (const m of stackMatches.slice(0, 6)) {
    const filePath = m[1].replace(/^\/+/, '');
    const lineNum = Number(m[2]);
    const f = app.files[filePath] || Object.values(app.files).find((x) => x.path.endsWith(filePath));
    if (f) {
      const lines = f.content.split('\n');
      const start = Math.max(0, lineNum - 3);
      const end = Math.min(lines.length, lineNum + 3);
      matchedLocations.push({
        file: f.path,
        line: lineNum,
        snippet: lines.slice(start, end).map((l, idx) => `${start + idx + 1}: ${l}`).join('\n'),
      });
    }
  }

  let rootCause = 'General runtime or build error';
  let suggestedFix = 'Inspect matched file lines and run run_build / run_typecheck.';
  let confidence = 0.65;

  if (/Cannot find module|Module not found/i.test(cleanErr)) {
    rootCause = 'Missing dependency or incorrect relative import path.';
    suggestedFix = 'Check import path spelling or add the missing package to package.json.';
    confidence = 0.88;
  } else if (/SyntaxError|Unexpected token|Expected/i.test(cleanErr)) {
    rootCause = 'Syntax error in TypeScript/JavaScript/JSON source.';
    suggestedFix = 'Fix syntax near the flagged line number and re-run run_build.';
    confidence = 0.9;
  } else if (/not authorized|scope|403/i.test(cleanErr)) {
    rootCause = 'Provider authorization scope mismatch.';
    suggestedFix = 'Verify provider token permissions or teamId scope in MCP Hub.';
    confidence = 0.92;
  } else if (/ENOENT|no such file/i.test(cleanErr)) {
    rootCause = 'Missing expected entrypoint or referenced file.';
    suggestedFix = 'Verify file path casing and output_directory / entryFile setting.';
    confidence = 0.85;
  }

  return {
    root_cause: rootCause,
    confidence,
    matched_locations: matchedLocations,
    suggested_fix: suggestedFix,
  };
}

// ============================================================================
// Templates & Design System Registry
// ============================================================================

export interface ProjectTemplateSpec {
  id: string;
  name: string;
  category: string;
  framework: string;
  description: string;
  entryFile: string;
  envRequirements: string[];
  files: Record<string, string>;
}

export const CORTEX_TEMPLATES: ProjectTemplateSpec[] = [
  {
    id: 'saas-dashboard',
    name: 'SaaS Operations Dashboard',
    category: 'saas',
    framework: 'static-html',
    description: 'Clean single-elevation operations console with KPI grid, tabular telemetry table, and dark mode.',
    entryFile: 'index.html',
    envRequirements: [],
    files: {
      'index.html': `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="description" content="SaaS Operations Console built with Cortex Core" />
  <title>Operations Console</title>
  <script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script>
</head>
<body class="bg-slate-50 text-slate-900 min-h-screen antialiased">
  <header class="border-b border-slate-200 bg-white px-6 py-4 flex items-center justify-between">
    <h1 class="font-semibold text-base tracking-tight">Operations Console</h1>
    <button onclick="refreshRows()" class="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white">Refresh</button>
  </header>
  <main class="max-w-5xl mx-auto p-6 space-y-6">
    <section class="grid grid-cols-1 sm:grid-cols-3 gap-4">
      <div class="rounded-xl border border-slate-200 bg-white p-4"><div class="text-xs text-slate-500">Active Deployments</div><div class="mt-1 font-mono text-2xl font-semibold tabular-nums">14</div></div>
      <div class="rounded-xl border border-slate-200 bg-white p-4"><div class="text-xs text-slate-500">Success Rate</div><div class="mt-1 font-mono text-2xl font-semibold text-emerald-600 tabular-nums">99.4%</div></div>
      <div class="rounded-xl border border-slate-200 bg-white p-4"><div class="text-xs text-slate-500">Median Build</div><div class="mt-1 font-mono text-2xl font-semibold tabular-nums">1.8s</div></div>
    </section>
    <section class="rounded-xl border border-slate-200 bg-white overflow-hidden">
      <table class="w-full text-left text-xs">
        <thead class="bg-slate-50 border-b border-slate-200 text-slate-500">
          <tr><th class="px-4 py-3">Service</th><th class="px-4 py-3">Environment</th><th class="px-4 py-3">Status</th><th class="px-4 py-3 text-right">Latency</th></tr>
        </thead>
        <tbody id="rows" class="divide-y divide-slate-200 font-mono"></tbody>
      </table>
    </section>
  </main>
  <script>
    const data = [
      ['api-gateway', 'production', 'healthy', '42ms'],
      ['worker-queue', 'production', 'healthy', '18ms'],
      ['preview-edge', 'preview', 'healthy', '27ms']
    ];
    function refreshRows() {
      document.getElementById('rows').innerHTML = data.map(r => '<tr><td class="px-4 py-3">'+r[0]+'</td><td class="px-4 py-3">'+r[1]+'</td><td class="px-4 py-3 text-emerald-600">'+r[2]+'</td><td class="px-4 py-3 text-right tabular-nums">'+r[3]+'</td></tr>').join('');
    }
    refreshRows();
  </script>
</body>
</html>`,
    },
  },
  {
    id: 'portfolio-vite',
    name: 'React + Vite Engineer Portfolio',
    category: 'portfolio',
    framework: 'vite-react',
    description: 'Minimal typographic developer portfolio scaffolded with React 19, Vite, and TypeScript.',
    entryFile: 'index.html',
    envRequirements: [],
    files: {
      'package.json': JSON.stringify(
        {
          name: 'cortex-portfolio-vite',
          private: true,
          version: '1.0.0',
          type: 'module',
          scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview' },
          dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
          devDependencies: { vite: '^6.0.0', '@vitejs/plugin-react': '^4.3.0', typescript: '^5.6.0' },
        },
        null,
        2,
      ),
      'index.html': `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><meta name="description" content="Software Engineer Portfolio" /><title>Engineer Portfolio</title></head>
<body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>
</html>`,
      'src/main.tsx': `import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);`,
      'src/App.tsx': `export default function App() {
  return (
    <main style={{ maxWidth: 760, margin: '64px auto', padding: '0 24px', fontFamily: 'system-ui, sans-serif' }}>
      <h1 style={{ fontSize: 36, fontWeight: 700, marginBottom: 12 }}>Systems &amp; Product Engineer</h1>
      <p style={{ color: '#475569', lineHeight: 1.6 }}>Building resilient web platforms, developer tooling, and agent infrastructure.</p>
    </main>
  );
}`,
    },
  },
  {
    id: 'static-landing',
    name: 'Editorial Product Landing Page',
    category: 'landing',
    framework: 'static-html',
    description: 'High-contrast static product landing page ready for instant zero-config Vercel deployment.',
    entryFile: 'index.html',
    envRequirements: [],
    files: {
      'index.html': `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="description" content="Product launch landing page built with Cortex Core" />
  <title>Launch Studio</title>
  <script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script>
</head>
<body class="bg-white text-slate-900 antialiased">
  <main class="max-w-4xl mx-auto px-6 py-20 space-y-10">
    <h1 class="text-4xl sm:text-5xl font-bold tracking-tight">Ship reliable software faster.</h1>
    <p class="text-lg text-slate-600 max-w-2xl">Inspect dependencies, verify builds, synchronize encrypted secrets, and deploy with confidence.</p>
    <a href="#features" class="inline-flex rounded-xl bg-slate-900 px-5 py-3 text-sm font-semibold text-white">Explore Features</a>
  </main>
</body>
</html>`,
    },
  },
  {
    id: 'pwa-notes',
    name: 'Offline-Ready PWA Notes App',
    category: 'pwa',
    framework: 'static-html',
    description: 'Installable Progressive Web App with manifest, service worker registration, and localStorage sync.',
    entryFile: 'index.html',
    envRequirements: [],
    files: {
      'index.html': `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><meta name="description" content="Offline-ready notes PWA" /><link rel="manifest" href="manifest.json" /><title>Field Notes PWA</title></head>
<body style="font-family:system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 20px;">
  <h1>Field Notes</h1>
  <textarea id="note" rows="8" style="width:100%;padding:12px;border:1px solid #cbd5e1;border-radius:10px;" placeholder="Write offline notes..."></textarea>
  <script>
    const el = document.getElementById('note');
    el.value = localStorage.getItem('cortex_pwa_note') || '';
    el.addEventListener('input', () => localStorage.setItem('cortex_pwa_note', el.value));
  </script>
</body>
</html>`,
      'manifest.json': JSON.stringify({ name: 'Field Notes', short_name: 'Notes', display: 'standalone', start_url: '/' }, null, 2),
    },
  },
];

// ============================================================================
// Project Memory Context & Architecture Decisions
// ============================================================================

export function getOrInitProjectMemory(uid: string, app: AccountApp): ProjectMemoryContext {
  const key = `${uid}:${app.id}`;
  const existing = coreState.projectMemory.get(key);
  if (existing) return existing;
  const intel = inspectProjectIntelligence(app);
  const created: ProjectMemoryContext = {
    project_id: app.id,
    summary: app.description || `Project "${app.name}"`,
    framework: intel.framework,
    conventions: [],
    deployment_targets: ['vercel'],
    constraints: [],
    decisions: [],
    recent_changes: [{ at: app.updatedAt, summary: `Initialized context (${Object.keys(app.files).length} files)` }],
    updated_at: Date.now(),
  };
  coreState.projectMemory.set(key, created);
  return created;
}

export function appendProjectChange(uid: string, projectId: string, summary: string) {
  const key = `${uid}:${projectId}`;
  const mem = coreState.projectMemory.get(key);
  if (!mem) return;
  mem.recent_changes.unshift({ at: Date.now(), summary });
  if (mem.recent_changes.length > 30) mem.recent_changes.length = 30;
  mem.updated_at = Date.now();
}

// ============================================================================
// API Routes Inspector & Generic HTTP Endpoint Tester
// ============================================================================

export function inspectAppApiRoutes(app: AccountApp) {
  const routes: Array<{ method: string; path: string; file: string; line: number }> = [];
  for (const f of Object.values(app.files)) {
    if (!/\.(ts|tsx|js|jsx|mjs)$/i.test(f.path)) continue;
    const lines = f.content.split('\n');
    lines.forEach((line, idx) => {
      const expressM = line.match(/\b(?:app|router)\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/i);
      if (expressM) {
        routes.push({ method: expressM[1].toUpperCase(), path: expressM[2], file: f.path, line: idx + 1 });
      }
    });
    const nextMatch = f.path.match(/^(?:src\/)?app(\/api\/.+)\/route\.(?:ts|js)$/i);
    if (nextMatch) {
      for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        if (new RegExp(`export\\s+(?:async\\s+)?function\\s+${method}\\b`).test(f.content)) {
          routes.push({ method, path: nextMatch[1], file: f.path, line: 1 });
        }
      }
    }
  }
  return routes;
}

export async function testPublicApiEndpoint(params: {
  uid: string;
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: unknown;
}) {
  const check = validatePublicHttpUrl(params.url, { requireHttps: false });
  if (!check.ok) {
    return { ok: false, error: check.error };
  }

  const safeHeaders: Record<string, string> = { ...(params.headers ?? {}) };
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const method = params.method || 'GET';
    const res = await fetch(check.url.toString(), {
      method,
      headers: safeHeaders,
      ...(params.body !== undefined && method !== 'GET'
        ? { body: typeof params.body === 'string' ? params.body : JSON.stringify(params.body) }
        : {}),
      signal: controller.signal,
    });
    const text = await res.text();
    recordAuditEvent(params.uid, 'api.tested', `${method} ${check.url.origin}${check.url.pathname}`, 'success', {
      detail: `status=${res.status}`,
    });
    return {
      ok: res.ok,
      status: res.status,
      duration_ms: Date.now() - startedAt,
      body_preview: text.slice(0, 4000),
    };
  } catch (err) {
    return {
      ok: false,
      duration_ms: Date.now() - startedAt,
      error: makeErrorObject('API_REQUEST_FAILED', err instanceof Error ? err.message : 'Request failed', 'runtime', {
        retryable: true,
      }),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function safeFileOpsHelpers(pathRaw: string) {
  return normalizeSafeWorkspacePath(pathRaw);
}
