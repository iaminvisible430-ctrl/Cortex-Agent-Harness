import * as esbuild from 'esbuild';
import type { WorkspaceFile } from '../../shared/types.ts';

function inlineWorkspaceScripts(html: string, files: Record<string, WorkspaceFile>, compiledJs: Map<string, string>): string {
  let out = html;

  // Inline local <link rel="stylesheet" href="...">
  out = out.replace(/<link\s+[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*\/?>/gi, (full, href) => {
    const clean = href.replace(/^\.\//, '').replace(/^\/+/, '');
    const candidate = files[clean] ?? files[`src/${clean}`];
    if (!candidate) return full;
    return `<style>\n${candidate.content}\n</style>`;
  });

  // Inline local <script ... src="..."></script>
  out = out.replace(/<script\s+([^>]*)src=["']([^"']+)["']([^>]*)><\/script>/gi, (full, _pre, src) => {
    if (/^https?:\/\//i.test(src)) return full;
    const clean = src.replace(/^\.\//, '').replace(/^\/+/, '');
    const code = compiledJs.get(clean) ?? compiledJs.get(`src/${clean}`);
    if (code === undefined) return full;
    return `<script type="module">\n${code}\n</script>`;
  });

  return out;
}

export async function bundleWorkspacePreview(files: Record<string, WorkspaceFile>): Promise<string> {
  const compiledJs = new Map<string, string>();

  for (const file of Object.values(files)) {
    if (
      file.path.endsWith('.js') ||
      file.path.endsWith('.mjs') ||
      file.path.endsWith('.ts') ||
      file.path.endsWith('.jsx') ||
      file.path.endsWith('.tsx')
    ) {
      const loader = file.path.endsWith('.tsx')
        ? 'tsx'
        : file.path.endsWith('.ts')
          ? 'ts'
          : file.path.endsWith('.jsx')
            ? 'jsx'
            : 'js';
      try {
        const result = await esbuild.transform(file.content, {
          loader,
          format: 'esm',
          target: 'es2022',
        });
        compiledJs.set(file.path, result.code);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Transform error';
        compiledJs.set(file.path, `console.error(${JSON.stringify(msg)});`);
      }
    }
  }

  const htmlFile = files['src/index.html'] ?? files['index.html'] ?? files['public/index.html'];
  if (htmlFile) {
    return inlineWorkspaceScripts(htmlFile.content, files, compiledJs);
  }

  const cssFiles = Object.values(files).filter((f) => f.path.endsWith('.css'));
  const cssBlock = cssFiles.map((f) => f.content).join('\n');
  const firstScript = [...compiledJs.entries()][0];

  if (firstScript) {
    return `<!doctype html>
<html lang="en">
<head><meta charset="UTF-8" /><style>${cssBlock}</style></head>
<body>
  <div id="root"></div>
  <div id="app"></div>
  <script type="module">${firstScript[1]}</script>
</body>
</html>`;
  }

  return `<!doctype html>
<html lang="en">
<head><meta charset="UTF-8" /></head>
<body style="font-family:system-ui,sans-serif;padding:32px;color:#334155;">
  <h2 style="margin:0 0 8px;">No HTML entry file found</h2>
  <p style="margin:0;font-size:14px;">Ask the agent to create <code>src/index.html</code> or <code>index.html</code> to render a live preview.</p>
</body>
</html>`;
}
