import * as esbuild from 'esbuild';
import type { WorkspaceFile } from '../../shared/types.ts';

function normalizePath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
}

function resolveVirtualFile(files: Record<string, WorkspaceFile>, rawPath: string): WorkspaceFile | undefined {
  const clean = normalizePath(rawPath);
  const candidates = [
    clean,
    `src/${clean}`,
    `${clean}.tsx`,
    `${clean}.ts`,
    `${clean}.jsx`,
    `${clean}.js`,
    `${clean}.css`,
    `src/${clean}.tsx`,
    `src/${clean}.ts`,
    `src/${clean}.jsx`,
    `src/${clean}.js`,
    `${clean}/index.tsx`,
    `${clean}/index.ts`,
    `${clean}/index.jsx`,
    `${clean}/index.js`,
  ];
  for (const key of candidates) {
    if (files[key]) return files[key];
  }
  return undefined;
}

async function bundleEntryModule(
  entryPath: string,
  files: Record<string, WorkspaceFile>,
): Promise<{ js: string; css: string; error?: string }> {
  const collectedCss: string[] = [];

  const virtualPlugin: esbuild.Plugin = {
    name: 'cortex-virtual-fs',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'entry-point') {
          return { path: normalizePath(args.path), namespace: 'cortex-vfs' };
        }
        if (args.path.startsWith('http://') || args.path.startsWith('https://')) {
          return { path: args.path, external: true };
        }
        if (args.path.startsWith('.') || args.path.startsWith('/')) {
          const importerDir =
            args.importer && args.importer.includes('/')
              ? args.importer.slice(0, args.importer.lastIndexOf('/'))
              : '';
          const joined = args.path.startsWith('/')
            ? args.path
            : importerDir
              ? `${importerDir}/${args.path}`
              : args.path;
          // Resolve .. segments
          const parts: string[] = [];
          for (const seg of joined.split('/')) {
            if (!seg || seg === '.') continue;
            if (seg === '..') parts.pop();
            else parts.push(seg);
          }
          const resolved = resolveVirtualFile(files, parts.join('/'));
          if (resolved) {
            return { path: resolved.path, namespace: 'cortex-vfs' };
          }
        }
        // Bare module imports (react, react-dom, lucide-react, etc.) resolve via esm.sh CDN
        const cleanPkg = args.path.replace(/^node:/, '');
        return { path: `https://esm.sh/${cleanPkg}`, external: true };
      });

      build.onLoad({ filter: /.*/, namespace: 'cortex-vfs' }, (args) => {
        const file = files[args.path] ?? resolveVirtualFile(files, args.path);
        if (!file) {
          return { contents: `export default {};`, loader: 'js' };
        }
        if (file.path.endsWith('.css')) {
          collectedCss.push(file.content);
          return { contents: '', loader: 'js' };
        }
        if (file.path.endsWith('.json')) {
          return { contents: file.content, loader: 'json' };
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

  try {
    const result = await esbuild.build({
      entryPoints: [entryPath],
      bundle: true,
      write: false,
      format: 'esm',
      target: 'es2022',
      jsx: 'automatic',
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
