import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import * as esbuild from 'esbuild';
import type { SessionState, TerminalEntry, WorkspaceFile } from '../../shared/types.ts';

const sessionCwds = new Map<string, string>();
const sessionVirtualDirs = new Map<string, Set<string>>();

function detectFileLang(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return 'tsx';
  if (lower.endsWith('.ts')) return 'typescript';
  if (lower.endsWith('.jsx')) return 'jsx';
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) return 'javascript';
  if (lower.endsWith('.html')) return 'html';
  if (lower.endsWith('.css')) return 'css';
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.md')) return 'markdown';
  if (lower.endsWith('.yml') || lower.endsWith('.yaml')) return 'yaml';
  if (lower.endsWith('.sql')) return 'sql';
  return 'text';
}

function normalizePosix(p: string): string {
  const parts = p.replace(/\\/g, '/').split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

function resolveWorkspacePath(cwd: string, target: string): string {
  const cleaned = target.replace(/^["']|["']$/g, '').trim();
  if (!cleaned || cleaned === '~' || cleaned === '/') return '';
  if (cleaned.startsWith('/')) {
    return normalizePosix(cleaned.slice(1));
  }
  const base = cwd === '/' ? '' : cwd.replace(/^\/+/, '');
  return normalizePosix(base ? `${base}/${cleaned}` : cleaned);
}

function getCwdDisplay(sessionId: string): string {
  return sessionCwds.get(sessionId) || '/';
}

function splitShellArgs(input: string): string[] {
  const args: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        cur += input[++i];
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        args.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) args.push(cur);
  return args;
}

function splitChainedCommands(raw: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ';' || (ch === '&' && raw[i + 1] === '&')) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      if (ch === '&') i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function collectDirectoryChildren(
  files: Record<string, WorkspaceFile>,
  dirs: Set<string>,
  relDir: string,
): Array<{ name: string; type: 'dir' | 'file'; size: number }> {
  const prefix = relDir ? `${relDir}/` : '';
  const map = new Map<string, { name: string; type: 'dir' | 'file'; size: number }>();

  for (const file of Object.values(files)) {
    if (prefix && !file.path.startsWith(prefix)) continue;
    const rest = prefix ? file.path.slice(prefix.length) : file.path;
    const slashIdx = rest.indexOf('/');
    if (slashIdx === -1) {
      map.set(`f:${rest}`, { name: rest, type: 'file', size: Buffer.byteLength(file.content, 'utf8') });
    } else {
      const dirName = rest.slice(0, slashIdx);
      map.set(`d:${dirName}`, { name: `${dirName}/`, type: 'dir', size: 0 });
    }
  }

  for (const d of dirs) {
    if (prefix && !d.startsWith(prefix)) continue;
    const rest = prefix ? d.slice(prefix.length) : d;
    const first = rest.split('/')[0];
    if (first && !map.has(`d:${first}`)) {
      map.set(`d:${first}`, { name: `${first}/`, type: 'dir', size: 0 });
    }
  }

  return [...map.values()].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

async function executeSandboxNode(
  code: string,
  session: SessionState,
  onFilesMutated: () => void,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const out: string[] = [];
  const errOut: string[] = [];

  const transformed = await esbuild.transform(code, {
    loader: 'ts',
    format: 'cjs',
    target: 'es2022',
  });

  const virtualFs = {
    existsSync: (p: string) => Boolean(session.files[normalizePosix(p)]),
    readFileSync: (p: string) => {
      const clean = normalizePosix(p);
      const f = session.files[clean];
      if (!f) throw new Error(`ENOENT: no such file '${clean}'`);
      return f.content;
    },
    writeFileSync: (p: string, content: string) => {
      const clean = normalizePosix(p);
      if (!clean) throw new Error('Invalid path');
      session.files[clean] = {
        path: clean,
        content: String(content),
        language: detectFileLang(clean),
        updatedAt: Date.now(),
      };
      onFilesMutated();
    },
    readdirSync: () => Object.keys(session.files).sort(),
  };

  const sandboxConsole = {
    log: (...items: unknown[]) =>
      out.push(items.map((x) => (typeof x === 'string' ? x : JSON.stringify(x, null, 2))).join(' ')),
    info: (...items: unknown[]) =>
      out.push(items.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')),
    warn: (...items: unknown[]) =>
      errOut.push('[warn] ' + items.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')),
    error: (...items: unknown[]) =>
      errOut.push(items.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')),
  };

  const moduleObj = { exports: {} as Record<string, unknown> };
  const context = vm.createContext({
    console: sandboxConsole,
    require: (id: string) => {
      if (id === 'fs' || id === 'node:fs') return virtualFs;
      throw new Error(`Sandbox require('${id}') is restricted to virtual 'fs'.`);
    },
    module: moduleObj,
    exports: moduleObj.exports,
    process: {
      env: { NODE_ENV: 'sandbox', WORKSPACE: 'cortex-sandbox' },
      cwd: () => '/workspace',
      version: process.version,
    },
    JSON,
    Math,
    Date,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Map,
    Set,
    Promise,
    Buffer,
  });

  try {
    const wrapped = `(async () => {\n${transformed.code}\n})()`;
    const script = new vm.Script(wrapped);
    const val = await Promise.race([
      script.runInContext(context, { timeout: 2500 }) as Promise<unknown>,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Sandbox script timed out after 3s')), 3000)),
    ]);
    if (val !== undefined && out.length === 0) {
      out.push(typeof val === 'string' ? val : JSON.stringify(val, null, 2));
    }
    return { stdout: out.join('\n'), stderr: errOut.join('\n'), exitCode: 0 };
  } catch (err) {
    errOut.push(err instanceof Error ? err.message : String(err));
    return { stdout: out.join('\n'), stderr: errOut.join('\n'), exitCode: 1 };
  }
}

export async function runTerminalCommand(
  session: SessionState,
  rawCommand: string,
  options?: { onWorkspaceMutated?: () => void },
): Promise<TerminalEntry & { mutated: boolean }> {
  const command = rawCommand.trim();
  const cwd = getCwdDisplay(session.id);
  const dirs = sessionVirtualDirs.get(session.id) ?? new Set<string>();
  sessionVirtualDirs.set(session.id, dirs);

  if (!command) {
    return {
      id: `term_${randomUUID().slice(0, 8)}`,
      command: '',
      stdout: '',
      stderr: '',
      exitCode: 0,
      cwd,
      timestamp: Date.now(),
      mutated: false,
    };
  }

  let mutated = false;
  const markMutated = () => {
    mutated = true;
    options?.onWorkspaceMutated?.();
  };

  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  let exitCode = 0;

  const subcommands = splitChainedCommands(command);
  for (const sub of subcommands) {
    const currentCwd = getCwdDisplay(session.id);
    const currentRelDir = currentCwd === '/' ? '' : currentCwd.slice(1);

    // Handle echo ... > file or echo ... >> file
    const redirMatch = sub.match(/^echo\s+([\s\S]*?)\s*(>>|>)\s*(\S+)$/);
    if (redirMatch) {
      let text = redirMatch[1].trim();
      if (
        (text.startsWith('"') && text.endsWith('"')) ||
        (text.startsWith("'") && text.endsWith("'"))
      ) {
        text = text.slice(1, -1);
      }
      text = text.replace(/\\n/g, '\n');
      const mode = redirMatch[2];
      const targetPath = resolveWorkspacePath(currentCwd, redirMatch[3]);
      if (!targetPath) {
        stderrLines.push('echo: invalid destination file path');
        exitCode = 1;
        break;
      }
      const prev = session.files[targetPath]?.content ?? '';
      const nextContent = mode === '>>' && prev ? `${prev}\n${text}` : text;
      session.files[targetPath] = {
        path: targetPath,
        content: nextContent,
        language: detectFileLang(targetPath),
        updatedAt: Date.now(),
      };
      markMutated();
      continue;
    }

    const args = splitShellArgs(sub);
    const cmd = args[0];

    switch (cmd) {
      case 'help': {
        stdoutLines.push(
          [
            'Cortex Sandboxed Terminal (Workspace Virtual POSIX + Node/TypeScript VM)',
            'Commands:',
            '  pwd, ls, ll, cd <dir>, find [prefix], cat <file>, head [-n N] <file>, tail [-n N] <file>',
            '  wc <file>, touch <file>, mkdir <dir>, echo "text" > <file>, rm <file>, mv <src> <dst>, cp <src> <dst>',
            '  grep <pattern> [file], esbuild <file>, node <file.js|ts>, node -e "<code>", git status, date, env, clear',
          ].join('\n'),
        );
        break;
      }
      case 'clear': {
        stdoutLines.push('__CLEAR__');
        break;
      }
      case 'pwd': {
        stdoutLines.push(`/workspace${currentCwd === '/' ? '' : currentCwd}`);
        break;
      }
      case 'whoami': {
        stdoutLines.push('cortex-sandbox');
        break;
      }
      case 'date': {
        stdoutLines.push(new Date().toISOString());
        break;
      }
      case 'env': {
        stdoutLines.push(
          [
            `WORKSPACE=/workspace`,
            `PWD=/workspace${currentCwd === '/' ? '' : currentCwd}`,
            `SANDBOX=cortex-vm`,
            `PRESET=${session.presetId}`,
            `PERMISSION_POLICY=${session.permissionPreset}`,
          ].join('\n'),
        );
        break;
      }
      case 'cd': {
        const dest = args[1] ?? '/';
        const resolved = resolveWorkspacePath(currentCwd, dest);
        sessionCwds.set(session.id, resolved ? `/${resolved}` : '/');
        break;
      }
      case 'ls':
      case 'll':
      case 'dir': {
        const flagLong = cmd === 'll' || args.includes('-l') || args.includes('-la');
        const pathArg = args.slice(1).find((a) => !a.startsWith('-'));
        const rel = pathArg ? resolveWorkspacePath(currentCwd, pathArg) : currentRelDir;
        const singleFile = rel ? session.files[rel] : undefined;
        if (singleFile) {
          stdoutLines.push(
            flagLong
              ? `-rw-r--r--  ${String(Buffer.byteLength(singleFile.content)).padStart(7)}  ${singleFile.path}`
              : singleFile.path,
          );
          break;
        }
        const entries = collectDirectoryChildren(session.files, dirs, rel);
        if (entries.length === 0) {
          stdoutLines.push('(empty directory)');
        } else if (flagLong) {
          stdoutLines.push(
            entries
              .map((e) =>
                e.type === 'dir'
                  ? `drwxr-xr-x        0  ${e.name}`
                  : `-rw-r--r--  ${String(e.size).padStart(7)}  ${e.name}`,
              )
              .join('\n'),
          );
        } else {
          stdoutLines.push(entries.map((e) => e.name).join('  '));
        }
        break;
      }
      case 'find': {
        const target = args[1] ? resolveWorkspacePath(currentCwd, args[1]) : currentRelDir;
        const prefix = target ? `${target}/` : '';
        const list = Object.keys(session.files)
          .filter((p) => !prefix || p === target || p.startsWith(prefix))
          .sort();
        stdoutLines.push(list.length > 0 ? list.map((p) => `./${p}`).join('\n') : '(no files)');
        break;
      }
      case 'mkdir': {
        const dirArg = args[1];
        if (!dirArg) {
          stderrLines.push('mkdir: missing operand');
          exitCode = 1;
        } else {
          const rel = resolveWorkspacePath(currentCwd, dirArg);
          if (rel) dirs.add(rel);
        }
        break;
      }
      case 'touch': {
        const target = args[1];
        if (!target) {
          stderrLines.push('touch: missing file operand');
          exitCode = 1;
          break;
        }
        const rel = resolveWorkspacePath(currentCwd, target);
        if (!rel) {
          stderrLines.push('touch: invalid path');
          exitCode = 1;
          break;
        }
        if (!session.files[rel]) {
          session.files[rel] = {
            path: rel,
            content: '',
            language: detectFileLang(rel),
            updatedAt: Date.now(),
          };
        } else {
          session.files[rel].updatedAt = Date.now();
        }
        markMutated();
        break;
      }
      case 'cat': {
        if (args.length < 2) {
          stderrLines.push('cat: missing file operand');
          exitCode = 1;
          break;
        }
        for (const fArg of args.slice(1)) {
          const rel = resolveWorkspacePath(currentCwd, fArg);
          const f = session.files[rel];
          if (!f) {
            stderrLines.push(`cat: ${fArg}: No such file in workspace`);
            exitCode = 1;
          } else {
            stdoutLines.push(f.content);
          }
        }
        break;
      }
      case 'head':
      case 'tail': {
        let count = 10;
        let fileArg = args[1];
        if (args[1] === '-n' && args[2]) {
          count = Math.max(1, Number(args[2]) || 10);
          fileArg = args[3];
        }
        if (!fileArg) {
          stderrLines.push(`${cmd}: missing file operand`);
          exitCode = 1;
          break;
        }
        const rel = resolveWorkspacePath(currentCwd, fileArg);
        const f = session.files[rel];
        if (!f) {
          stderrLines.push(`${cmd}: ${fileArg}: No such file in workspace`);
          exitCode = 1;
          break;
        }
        const lines = f.content.split('\n');
        stdoutLines.push((cmd === 'head' ? lines.slice(0, count) : lines.slice(-count)).join('\n'));
        break;
      }
      case 'wc': {
        const fileArg = args.slice(1).find((a) => !a.startsWith('-'));
        if (!fileArg) {
          stderrLines.push('wc: missing file operand');
          exitCode = 1;
          break;
        }
        const rel = resolveWorkspacePath(currentCwd, fileArg);
        const f = session.files[rel];
        if (!f) {
          stderrLines.push(`wc: ${fileArg}: No such file`);
          exitCode = 1;
          break;
        }
        const lineCount = f.content ? f.content.split('\n').length : 0;
        const wordCount = f.content.trim() ? f.content.trim().split(/\s+/).length : 0;
        const byteCount = Buffer.byteLength(f.content, 'utf8');
        stdoutLines.push(`  ${lineCount}  ${wordCount}  ${byteCount} ${rel}`);
        break;
      }
      case 'rm': {
        const fileArg = args.slice(1).find((a) => !a.startsWith('-'));
        if (!fileArg) {
          stderrLines.push('rm: missing operand');
          exitCode = 1;
          break;
        }
        const rel = resolveWorkspacePath(currentCwd, fileArg);
        if (session.files[rel]) {
          delete session.files[rel];
          markMutated();
        } else if (dirs.has(rel)) {
          dirs.delete(rel);
        } else {
          stderrLines.push(`rm: cannot remove '${fileArg}': No such file`);
          exitCode = 1;
        }
        break;
      }
      case 'mv':
      case 'cp': {
        const [, srcArg, dstArg] = args;
        if (!srcArg || !dstArg) {
          stderrLines.push(`${cmd}: missing source or destination`);
          exitCode = 1;
          break;
        }
        const src = resolveWorkspacePath(currentCwd, srcArg);
        const dst = resolveWorkspacePath(currentCwd, dstArg);
        const f = session.files[src];
        if (!f) {
          stderrLines.push(`${cmd}: cannot stat '${srcArg}': No such file`);
          exitCode = 1;
          break;
        }
        session.files[dst] = {
          path: dst,
          content: f.content,
          language: detectFileLang(dst),
          updatedAt: Date.now(),
        };
        if (cmd === 'mv' && src !== dst) delete session.files[src];
        markMutated();
        break;
      }
      case 'grep': {
        const cleanArgs = args.slice(1).filter((a) => a !== '-i' && a !== '-n');
        const pattern = cleanArgs[0];
        const fileTarget = cleanArgs[1] ? resolveWorkspacePath(currentCwd, cleanArgs[1]) : null;
        if (!pattern) {
          stderrLines.push('grep: missing search pattern');
          exitCode = 1;
          break;
        }
        let regex: RegExp;
        try {
          regex = new RegExp(pattern, 'i');
        } catch {
          regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        }
        const hits: string[] = [];
        for (const f of Object.values(session.files)) {
          if (fileTarget && f.path !== fileTarget) continue;
          f.content.split('\n').forEach((line, idx) => {
            if (regex.test(line)) {
              hits.push(`${f.path}:${idx + 1}: ${line}`);
            }
          });
        }
        stdoutLines.push(hits.slice(0, 60).join('\n') || '(no matches)');
        if (hits.length === 0) exitCode = 1;
        break;
      }
      case 'echo': {
        stdoutLines.push(args.slice(1).join(' '));
        break;
      }
      case 'node': {
        if (args[1] === '-e' || args[1] === '--eval') {
          const code = args.slice(2).join(' ');
          const res = await executeSandboxNode(code, session, markMutated);
          if (res.stdout) stdoutLines.push(res.stdout);
          if (res.stderr) stderrLines.push(res.stderr);
          exitCode = res.exitCode;
        } else if (args[1]) {
          const rel = resolveWorkspacePath(currentCwd, args[1]);
          const file = session.files[rel];
          if (!file) {
            stderrLines.push(`node: cannot find module '/workspace/${rel}'`);
            exitCode = 1;
          } else {
            const res = await executeSandboxNode(file.content, session, markMutated);
            if (res.stdout) stdoutLines.push(res.stdout);
            if (res.stderr) stderrLines.push(res.stderr);
            exitCode = res.exitCode;
          }
        } else {
          stderrLines.push('Usage: node <file.js|ts> or node -e "<code>"');
          exitCode = 1;
        }
        break;
      }
      case 'esbuild': {
        const target = args[1] ? resolveWorkspacePath(currentCwd, args[1]) : null;
        const files = Object.values(session.files).filter((f) => {
          if (target && f.path !== target) return false;
          return /\.(js|mjs|ts|jsx|tsx|css)$/i.test(f.path);
        });
        if (files.length === 0) {
          stdoutLines.push('esbuild: no JS/TS/CSS files matched in workspace.');
          break;
        }
        for (const f of files) {
          const loader = f.path.endsWith('.tsx')
            ? 'tsx'
            : f.path.endsWith('.ts')
              ? 'ts'
              : f.path.endsWith('.jsx')
                ? 'jsx'
                : f.path.endsWith('.css')
                  ? 'css'
                  : 'js';
          try {
            await esbuild.transform(f.content, { loader, format: 'esm', target: 'es2022' });
            stdoutLines.push(`PASS ${f.path}`);
          } catch (err) {
            stderrLines.push(`FAIL ${f.path}: ${err instanceof Error ? err.message : String(err)}`);
            exitCode = 1;
          }
        }
        break;
      }
      case 'git': {
        if (args[1] === 'status') {
          const files = Object.keys(session.files).sort();
          stdoutLines.push(
            files.length === 0
              ? 'On virtual workspace (clean — 0 files)'
              : `On virtual workspace (${files.length} tracked files):\n` +
                  files.map((f) => `  modified: ${f}`).join('\n'),
          );
        } else {
          stdoutLines.push('Supported git subcommands in sandbox: git status');
        }
        break;
      }
      default: {
        stderrLines.push(`cortex-sh: ${cmd}: command not found (run "help" for sandbox commands)`);
        exitCode = 127;
      }
    }

    if (exitCode !== 0 && subcommands.length > 1) {
      break;
    }
  }

  return {
    id: `term_${randomUUID().slice(0, 8)}`,
    command,
    stdout: stdoutLines.join('\n'),
    stderr: stderrLines.join('\n'),
    exitCode,
    cwd: getCwdDisplay(session.id),
    timestamp: Date.now(),
    mutated,
  };
}
