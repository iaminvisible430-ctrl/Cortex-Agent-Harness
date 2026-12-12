import * as esbuild from 'esbuild';
import type { WorkspaceFile } from '../../shared/types.ts';

export interface BundleDiagnostic {
  file: string;
  line?: number;
  code: 'MISSING_EXPORT' | 'UNRESOLVED_IMPORT' | 'BUILD_ERROR';
  message: string;
}

export interface BundleVerificationResult {
  ok: boolean;
  previewBytes: number;
  checkedEntrypoints: string[];
  errors: BundleDiagnostic[];
}

function normalizePath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
}

function resolveDotSegments(rawPath: string): string {
  const parts: string[] = [];
  for (const seg of rawPath.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

interface AliasRule {
  prefix: string;
  targets: string[];
}

function extractWorkspaceAliases(files: Record<string, WorkspaceFile>): AliasRule[] {
  const rules: AliasRule[] = [];
  const tsconfigRaw =
    files['tsconfig.json']?.content ??
    files['tsconfig.app.json']?.content ??
    files['jsconfig.json']?.content;

  let baseUrl = '';
  if (tsconfigRaw) {
    try {
      // Strip // and /* */ comments and trailing commas gently for JSONC tsconfig files
      const stripped = tsconfigRaw
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
        .replace(/,\s*([}\]])/g, '$1');
      const parsed = JSON.parse(stripped) as {
        compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
      };
      baseUrl = normalizePath(parsed.compilerOptions?.baseUrl ?? '');
      const paths = parsed.compilerOptions?.paths ?? {};
      for (const [pat, targetList] of Object.entries(paths)) {
        if (!Array.isArray(targetList) || targetList.length === 0) continue;
        const prefix = pat.replace(/\*$/, '');
        if (!prefix) continue;
        const targets = targetList.map((t) => {
          const cleanTarget = normalizePath(t.replace(/\*$/, ''));
          return baseUrl && baseUrl !== '.' ? normalizePath(`${baseUrl}/${cleanTarget}`) : cleanTarget;
        });
        rules.push({ prefix, targets });
      }
    } catch {
      // Ignore malformed tsconfig comments; fallback rules below still cover @/
    }
  }

  // Always support Vite standard @/ alias -> src/ (or root)
  if (!rules.some((r) => r.prefix === '@/')) {
    rules.push({ prefix: '@/', targets: ['src/', ''] });
  }
  if (!rules.some((r) => r.prefix === '~/')) {
    rules.push({ prefix: '~/', targets: ['src/', ''] });
  }
  return rules;
}

function resolveVirtualFileExactOrExt(
  files: Record<string, WorkspaceFile>,
  cleanInput: string,
  allowSrcFallback: boolean,
): WorkspaceFile | undefined {
  const clean = resolveDotSegments(cleanInput);
  if (!clean) return undefined;
  const baseCandidates = [
    clean,
    `${clean}.tsx`,
    `${clean}.ts`,
    `${clean}.jsx`,
    `${clean}.js`,
    `${clean}.mjs`,
    `${clean}.css`,
    `${clean}.json`,
    `${clean}/index.tsx`,
    `${clean}/index.ts`,
    `${clean}/index.jsx`,
    `${clean}/index.js`,
    `${clean}/index.mjs`,
  ];
  for (const key of baseCandidates) {
    if (files[key]) return files[key];
  }
  if (allowSrcFallback && !clean.startsWith('src/')) {
    const srcCandidates = [
      `src/${clean}`,
      `src/${clean}.tsx`,
      `src/${clean}.ts`,
      `src/${clean}.jsx`,
      `src/${clean}.js`,
      `src/${clean}/index.tsx`,
      `src/${clean}/index.ts`,
    ];
    for (const key of srcCandidates) {
      if (files[key]) return files[key];
    }
  }
  return undefined;
}

function resolveVirtualFile(files: Record<string, WorkspaceFile>, rawPath: string): WorkspaceFile | undefined {
  return resolveVirtualFileExactOrExt(files, normalizePath(rawPath), true);
}

function tryResolveLocalImport(
  specifier: string,
  importerPath: string,
  files: Record<string, WorkspaceFile>,
  aliases: AliasRule[],
): { isLocal: boolean; file?: WorkspaceFile } {
  if (specifier.startsWith('http://') || specifier.startsWith('https://') || specifier.startsWith('data:')) {
    return { isLocal: false };
  }

  // Relative or root-absolute workspace import
  if (specifier.startsWith('.') || specifier.startsWith('/')) {
    const importerDir =
      importerPath && importerPath.includes('/')
        ? importerPath.slice(0, importerPath.lastIndexOf('/'))
        : '';
    const joined = specifier.startsWith('/')
      ? specifier.replace(/^\/+/, '')
      : importerDir
        ? `${importerDir}/${specifier}`
        : specifier;
    const clean = resolveDotSegments(joined);
    // For root-relative paths like "/src/main.tsx" or relative "./foo", check exact/ext match without fuzzy src/ unless already matched
    const file = resolveVirtualFileExactOrExt(files, clean, specifier.startsWith('/'));
    return { isLocal: true, file };
  }

  // Path alias import (e.g. @/components/Foo or @/lib/avatarMedia)
  for (const rule of aliases) {
    if (specifier.startsWith(rule.prefix)) {
      const rest = specifier.slice(rule.prefix.length);
      for (const targetBase of rule.targets) {
        const candidate = targetBase ? `${targetBase.replace(/\/+$/, '')}/${rest}` : rest;
        const file = resolveVirtualFileExactOrExt(files, candidate, false);
        if (file) return { isLocal: true, file };
      }
      return { isLocal: true, file: undefined };
    }
  }

  return { isLocal: false };
}

function createVirtualPlugin(
  files: Record<string, WorkspaceFile>,
  collectedCss: string[],
  options: { strictLocalImports: boolean },
): esbuild.Plugin {
  const aliases = extractWorkspaceAliases(files);
  return {
    name: 'cortex-virtual-fs',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'entry-point') {
          return { path: normalizePath(args.path), namespace: 'cortex-vfs' };
        }
        if (args.path.startsWith('http://') || args.path.startsWith('https://') || args.path.startsWith('data:')) {
          return { path: args.path, external: true };
        }

        const importerClean = normalizePath(args.importer || '');
        const resolved = tryResolveLocalImport(args.path, importerClean, files, aliases);
        if (resolved.isLocal) {
          if (resolved.file) {
            return { path: resolved.file.path, namespace: 'cortex-vfs' };
          }
          if (options.strictLocalImports) {
            return {
              errors: [
                {
                  text: `[UNRESOLVED_IMPORT] Could not resolve "${args.path}" from "${importerClean || 'workspace'}"`,
                },
              ],
            };
          }
        }

        // Bare npm imports (react, react-dom, lucide-react, etc.) resolve via esm.sh CDN / external
        const cleanPkg = args.path.replace(/^node:/, '');
        return { path: `https://esm.sh/${cleanPkg}`, external: true };
      });

      build.onLoad({ filter: /.*/, namespace: 'cortex-vfs' }, (args) => {
        const cleanPath = normalizePath(args.path);
        const file = files[cleanPath] ?? resolveVirtualFileExactOrExt(files, cleanPath, false);
        if (!file) {
          if (options.strictLocalImports) {
            return {
              errors: [{ text: `[UNRESOLVED_IMPORT] Virtual file not found: ${cleanPath}` }],
            };
          }
          return { contents: `export default {};`, loader: 'js' };
        }
        if (file.path.endsWith('.css')) {
          collectedCss.push(file.content);
          return { contents: '', loader: 'js' };
        }
        if (file.path.endsWith('.json')) {
          return { contents: file.content, loader: 'json' };
        }
        if (/\.(svg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf)$/i.test(file.path)) {
          return { contents: `export default ${JSON.stringify(`/${file.path}`)};`, loader: 'js' };
        }
        const loader: esbuild.Loader = file.path.endsWith('.tsx')
          ? 'tsx'
          : file.path.endsWith('.ts')
            ? 'ts'
            : file.path.endsWith('.jsx')
              ? 'jsx'
              : 'js';
        return { contents: file.content, loader };
      });
    },
  };
}

async function bundleEntryModule(
  entryPath: string,
  files: Record<string, WorkspaceFile>,
): Promise<{ js: string; css: string; error?: string }> {
  const collectedCss: string[] = [];
  const virtualPlugin = createVirtualPlugin(files, collectedCss, { strictLocalImports: false });

  try {
    const result = await esbuild.build({
      entryPoints: [entryPath],
      bundle: true,
      write: false,
      format: 'esm',
      target: 'es2022',
      jsx: 'automatic',
      logLevel: 'silent',
      plugins: [virtualPlugin],
    });
    const js = result.outputFiles?.[0]?.text ?? '';
    return { js, css: collectedCss.join('\n') };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Bundle error';
    return {
      js: `console.error(${JSON.stringify(msg)});`,
      css: collectedCss.join('\n'),
      error: msg,
    };
  }
}

function classifyEsbuildMessage(msg: esbuild.Message): BundleDiagnostic {
  const text = msg.text || 'Bundle error';
  const fileFromLocation = msg.location?.file
    ? msg.location.file.replace(/^cortex-vfs:/, '')
    : 'bundle';
  const line = msg.location?.line;

  if (/No matching export in/i.test(text)) {
    return {
      file: fileFromLocation,
      line,
      code: 'MISSING_EXPORT',
      message: `[MISSING_EXPORT] ${text}`,
    };
  }
  if (/\[UNRESOLVED_IMPORT\]|Could not resolve/i.test(text)) {
    return {
      file: fileFromLocation,
      line,
      code: 'UNRESOLVED_IMPORT',
      message: text.startsWith('[UNRESOLVED_IMPORT]') ? text : `[UNRESOLVED_IMPORT] ${text}`,
    };
  }
  return {
    file: fileFromLocation,
    line,
    code: 'BUILD_ERROR',
    message: text,
  };
}

export async function verifyWorkspaceBundle(
  files: Record<string, WorkspaceFile>,
): Promise<BundleVerificationResult> {
  const errors: BundleDiagnostic[] = [];
  const htmlFile = files['index.html'] ?? files['src/index.html'] ?? files['public/index.html'];
  const entryPoints: string[] = [];

  if (htmlFile) {
    const cssMatches = [...htmlFile.content.matchAll(/<link\s+[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*\/?>/gi)];
    for (const m of cssMatches) {
      const href = m[1];
      if (!href || /^https?:\/\//i.test(href) || href.startsWith('data:')) continue;
      const candidate = resolveVirtualFileExactOrExt(files, normalizePath(href), true);
      if (!candidate) {
        errors.push({
          file: htmlFile.path,
          code: 'UNRESOLVED_IMPORT',
          message: `[UNRESOLVED_IMPORT] Stylesheet "${href}" referenced by ${htmlFile.path} was not found in workspace.`,
        });
      }
    }

    const scriptMatches = [...htmlFile.content.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)];
    for (const m of scriptMatches) {
      const src = m[1];
      if (!src || /^https?:\/\//i.test(src) || src.startsWith('data:')) continue;
      const cleanSrc = normalizePath(src);
      const entry =
        files[cleanSrc] ?? resolveVirtualFileExactOrExt(files, cleanSrc, false);
      if (!entry) {
        errors.push({
          file: htmlFile.path,
          code: 'UNRESOLVED_IMPORT',
          message: `[UNRESOLVED_IMPORT] Failed to resolve "${src}" from "${htmlFile.path}"`,
        });
      } else if (!entryPoints.includes(entry.path)) {
        entryPoints.push(entry.path);
      }
    }
  }

  if (entryPoints.length === 0) {
    const primaryCandidates = [
      'src/main.tsx',
      'src/main.ts',
      'src/main.jsx',
      'src/main.js',
      'src/index.tsx',
      'src/index.ts',
      'src/index.jsx',
      'src/index.js',
      'src/App.tsx',
      'src/App.jsx',
      'app/layout.tsx',
      'app/page.tsx',
      'src/app/layout.tsx',
      'src/app/page.tsx',
    ];
    for (const c of primaryCandidates) {
      if (files[c]) {
        entryPoints.push(c);
        break;
      }
    }
  }

  // Include all client source modules under src/ (and root .ts/.tsx/.jsx/.js except configs)
  // so unreferenced/lazy/barrel modules with broken imports or missing exports are also verified.
  const allClientModules = Object.values(files)
    .map((f) => f.path)
    .filter(
      (p) =>
        /\.(tsx?|jsx?|mjs)$/i.test(p) &&
        !/\.(d\.ts|(?:test|spec)\.(?:ts|tsx|js|jsx))$/i.test(p) &&
        !p.startsWith('server/') &&
        !p.startsWith('api/') &&
        !/^(?:vite|tailwind|postcss|eslint|vitest|jest|next)\.config\./i.test(p),
    )
    .sort();

  const targetsToBundle = [...new Set([...entryPoints, ...allClientModules])];
  const checkedEntrypoints: string[] = [];
  const visitedFiles = new Set<string>();
  const seenDiag = new Set<string>();
  let previewBytes = 0;

  const pushDiag = (d: BundleDiagnostic) => {
    const key = `${d.file}:${d.line ?? 0}:${d.code}:${d.message}`;
    if (!seenDiag.has(key)) {
      seenDiag.add(key);
      errors.push(d);
    }
  };

  for (const ep of targetsToBundle) {
    // If this non-primary module was already bundled cleanly as a dependency of an earlier entrypoint, skip redundant build
    if (!entryPoints.includes(ep) && visitedFiles.has(ep)) continue;
    checkedEntrypoints.push(ep);
    const collectedCss: string[] = [];
    const strictPlugin = createVirtualPlugin(files, collectedCss, { strictLocalImports: true });
    try {
      const res = await esbuild.build({
        entryPoints: [ep],
        bundle: true,
        write: false,
        metafile: true,
        format: 'esm',
        target: 'es2022',
        jsx: 'automatic',
        logLevel: 'silent',
        plugins: [strictPlugin],
      });
      if (res.metafile?.inputs) {
        for (const inputKey of Object.keys(res.metafile.inputs)) {
          visitedFiles.add(normalizePath(inputKey.replace(/^cortex-vfs:/, '')));
        }
      }
      if (entryPoints.includes(ep) || previewBytes === 0) {
        previewBytes += (res.outputFiles ?? []).reduce((acc, f) => acc + f.contents.byteLength, 0);
      }
    } catch (err) {
      const failure = err as Partial<esbuild.BuildFailure>;
      if (Array.isArray(failure.errors) && failure.errors.length > 0) {
        for (const msg of failure.errors) {
          pushDiag(classifyEsbuildMessage(msg));
        }
      } else {
        pushDiag({
          file: ep,
          code: 'BUILD_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return {
    ok: errors.length === 0,
    previewBytes,
    checkedEntrypoints,
    errors,
  };
}

export async function bundleWorkspacePreview(files: Record<string, WorkspaceFile>): Promise<string> {
  const htmlFile = files['index.html'] ?? files['src/index.html'] ?? files['public/index.html'];

  // Detect primary JS/TS/TSX entry for Vite/React/Vercel projects
  const viteOrReactEntry =
    files['src/main.tsx']?.path ??
    files['src/main.jsx']?.path ??
    files['src/index.tsx']?.path ??
    files['src/index.jsx']?.path ??
    files['src/App.tsx']?.path ??
    files['src/App.jsx']?.path;

  if (htmlFile) {
    let out = htmlFile.content;

    // Inline local <link rel="stylesheet" href="...">
    out = out.replace(/<link\s+[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*\/?>/gi, (full, href) => {
      if (/^https?:\/\//i.test(href)) return full;
      const candidate = resolveVirtualFile(files, href);
      if (!candidate) return full;
      return `<style>\n${candidate.content}\n</style>`;
    });

    const bundledCssBlocks: string[] = [];

    // Collect local <script src="..."> matches and bundle them properly (supports Vite React imports)
    const scriptMatches = [...out.matchAll(/<script\s+([^>]*)src=["']([^"']+)["']([^>]*)><\/script>/gi)];
    for (const match of scriptMatches) {
      const [full, , src] = match;
      if (/^https?:\/\//i.test(src)) continue;
      const entry = resolveVirtualFile(files, src);
      if (!entry) continue;
      const bundled = await bundleEntryModule(entry.path, files);
      if (bundled.css) bundledCssBlocks.push(bundled.css);
      const scriptTag = `<script type="module">\n${bundled.js}\n</script>`;
      out = out.replace(full, () => scriptTag);
    }

    if (bundledCssBlocks.length > 0) {
      out = out.replace(/<\/head>/i, `<style>\n${bundledCssBlocks.join('\n')}\n</style>\n</head>`);
    }
    return out;
  }

  const fallbackEntry =
    viteOrReactEntry ??
    Object.values(files).find(
      (f) =>
        f.path.endsWith('.tsx') ||
        f.path.endsWith('.ts') ||
        f.path.endsWith('.jsx') ||
        f.path.endsWith('.js'),
    )?.path;

  if (fallbackEntry) {
    const bundled = await bundleEntryModule(fallbackEntry, files);
    const cssFiles = Object.values(files)
      .filter((f) => f.path.endsWith('.css'))
      .map((f) => f.content)
      .join('\n');
    const isReact =
      fallbackEntry.endsWith('.tsx') ||
      fallbackEntry.endsWith('.jsx') ||
      Object.values(files).some((f) => f.content.includes('from \'react\'') || f.content.includes('from "react"'));

    const mountCode =
      isReact && (fallbackEntry.endsWith('App.tsx') || fallbackEntry.endsWith('App.jsx'))
        ? `import React from 'https://esm.sh/react@19';\nimport { createRoot } from 'https://esm.sh/react-dom@19/client';\n${bundled.js}\nconst __root = document.getElementById('root');\nif (__root && typeof App !== 'undefined') { createRoot(__root).render(React.createElement(App)); }`
        : bundled.js;

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script>
  <style>${cssFiles}\n${bundled.css}</style>
</head>
<body>
  <div id="root"></div>
  <div id="app"></div>
  <script type="module">${mountCode}</script>
</body>
</html>`;
  }

  return `<!doctype html>
<html lang="en">
<head><meta charset="UTF-8" /></head>
<body style="font-family:system-ui,sans-serif;padding:32px;color:#334155;">
  <h2 style="margin:0 0 8px;">No HTML entry file found</h2>
  <p style="margin:0;font-size:14px;">Ask the agent to create <code>index.html</code> or <code>src/App.tsx</code> to render a live preview.</p>
</body>
</html>`;
}
