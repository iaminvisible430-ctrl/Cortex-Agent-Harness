import type { AccountApp, WorkspaceFile } from '../../../shared/types.ts';

export type DetectedFrameworkId =
  | 'nextjs'
  | 'vite-react'
  | 'vite-vue'
  | 'vite-svelte'
  | 'vite'
  | 'astro'
  | 'sveltekit'
  | 'angular'
  | 'express-node'
  | 'static-html'
  | 'unknown';

export type PackageManagerId = 'pnpm' | 'yarn' | 'bun' | 'npm' | 'none';

export interface MonorepoSubproject {
  root_directory: string;
  name: string;
  framework: DetectedFrameworkId;
  has_package_json: boolean;
  has_index_html: boolean;
  output_directory: string | null;
}

export interface FrameworkInspectionReport {
  project_id: string;
  project_name: string;
  framework: DetectedFrameworkId;
  vercel_framework_preset: string | null;
  confidence: number;
  rendering_mode: 'static' | 'ssr' | 'hybrid' | 'api-service' | 'unknown';
  package_manager: PackageManagerId;
  lockfile: string | null;
  lockfile_consistent: boolean;
  node_engine: string | null;
  install_command: string | null;
  build_command: string | null;
  dev_command: string | null;
  start_command: string | null;
  output_directory: string | null;
  output_directory_ambiguous: boolean;
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  dev_dependencies: Record<string, string>;
  missing_or_conflicting_deps: string[];
  monorepo: {
    is_monorepo: boolean;
    workspaces: string[];
    subprojects: MonorepoSubproject[];
    ambiguous: boolean;
  };
  evidence: string[];
  capabilities: {
    can_bundle_preview: boolean;
    can_typecheck: boolean;
    can_run_build: boolean;
    deployable_to_vercel: boolean;
  };
}

function parseJsonSafe<T>(raw: string | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

interface PackageJsonShape {
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  engines?: { node?: string };
  workspaces?: string[] | { packages?: string[] };
}

function getScopedFiles(
  files: Record<string, WorkspaceFile>,
  rootDir?: string,
): Record<string, WorkspaceFile> {
  const cleanRoot = (rootDir ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleanRoot) return files;
  const prefix = `${cleanRoot}/`;
  const scoped: Record<string, WorkspaceFile> = {};
  for (const [p, f] of Object.entries(files)) {
    if (p.startsWith(prefix)) {
      const rel = p.slice(prefix.length);
      scoped[rel] = { ...f, path: rel };
    }
  }
  return scoped;
}

export function detectPackageManager(files: Record<string, WorkspaceFile>): {
  package_manager: PackageManagerId;
  lockfile: string | null;
  consistent: boolean;
  warnings: string[];
} {
  const presentLockfiles = [
    'pnpm-lock.yaml',
    'yarn.lock',
    'bun.lockb',
    'bun.lock',
    'package-lock.json',
  ].filter((lf) => Boolean(files[lf]));

  const warnings: string[] = [];
  if (presentLockfiles.length > 1) {
    warnings.push(`Multiple lockfiles detected (${presentLockfiles.join(', ')}).`);
  }

  if (files['pnpm-lock.yaml']) {
    return { package_manager: 'pnpm', lockfile: 'pnpm-lock.yaml', consistent: presentLockfiles.length === 1, warnings };
  }
  if (files['yarn.lock']) {
    return { package_manager: 'yarn', lockfile: 'yarn.lock', consistent: presentLockfiles.length === 1, warnings };
  }
  if (files['bun.lockb'] || files['bun.lock']) {
    return {
      package_manager: 'bun',
      lockfile: files['bun.lockb'] ? 'bun.lockb' : 'bun.lock',
      consistent: presentLockfiles.length === 1,
      warnings,
    };
  }
  if (files['package-lock.json']) {
    return { package_manager: 'npm', lockfile: 'package-lock.json', consistent: presentLockfiles.length === 1, warnings };
  }
  if (files['package.json']) {
    return { package_manager: 'npm', lockfile: null, consistent: true, warnings };
  }
  return { package_manager: 'none', lockfile: null, consistent: true, warnings };
}

function inferFromScopedFiles(
  files: Record<string, WorkspaceFile>,
): {
  framework: DetectedFrameworkId;
  vercelPreset: string | null;
  confidence: number;
  rendering: FrameworkInspectionReport['rendering_mode'];
  outputDir: string | null;
  ambiguousOutput: boolean;
  buildCmd: string | null;
  devCmd: string | null;
  installCmd: string | null;
  startCmd: string | null;
  evidence: string[];
  conflicts: string[];
  pkg: PackageJsonShape | null;
} {
  const pkg = parseJsonSafe<PackageJsonShape>(files['package.json']?.content);
  const deps: Record<string, string> = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  const scripts = pkg?.scripts ?? {};
  const evidence: string[] = [];
  const conflicts: string[] = [];
  const pm = detectPackageManager(files);
  const installCmd =
    pm.package_manager === 'none'
      ? null
      : pm.package_manager === 'pnpm'
        ? 'pnpm install'
        : pm.package_manager === 'yarn'
          ? 'yarn install'
          : pm.package_manager === 'bun'
            ? 'bun install'
            : 'npm install';

  const hasViteCfg = Boolean(files['vite.config.ts'] || files['vite.config.js'] || files['vite.config.mjs']);
  const hasNextCfg = Boolean(files['next.config.js'] || files['next.config.mjs'] || files['next.config.ts']);
  const hasAstroCfg = Boolean(files['astro.config.mjs'] || files['astro.config.ts']);
  const hasSvelteCfg = Boolean(files['svelte.config.js'] || files['svelte.config.ts']);
  const hasAngularJson = Boolean(files['angular.json']);
  const hasHtml = Boolean(files['index.html'] || files['public/index.html']);
  const vercelCfg = parseJsonSafe<{ outputDirectory?: string; buildCommand?: string; framework?: string }>(
    files['vercel.json']?.content,
  );

  if (deps['next'] || hasNextCfg) {
    evidence.push(deps['next'] ? `package.json dependency "next": ${deps['next']}` : 'next.config.* present');
    return {
      framework: 'nextjs',
      vercelPreset: 'nextjs',
      confidence: 0.96,
      rendering: 'hybrid',
      outputDir: vercelCfg?.outputDirectory || '.next',
      ambiguousOutput: false,
      buildCmd: scripts.build || vercelCfg?.buildCommand || 'next build',
      devCmd: scripts.dev || 'next dev',
      installCmd,
      startCmd: scripts.start || 'next start',
      evidence,
      conflicts,
      pkg,
    };
  }

  if (deps['astro'] || hasAstroCfg) {
    evidence.push(deps['astro'] ? `package.json dependency "astro"` : 'astro.config.* present');
    return {
      framework: 'astro',
      vercelPreset: 'astro',
      confidence: 0.95,
      rendering: 'hybrid',
      outputDir: vercelCfg?.outputDirectory || 'dist',
      ambiguousOutput: false,
      buildCmd: scripts.build || 'astro build',
      devCmd: scripts.dev || 'astro dev',
      installCmd,
      startCmd: scripts.preview || 'astro preview',
      evidence,
      conflicts,
      pkg,
    };
  }

  if (deps['@sveltejs/kit'] || hasSvelteCfg) {
    evidence.push(deps['@sveltejs/kit'] ? '@sveltejs/kit dependency' : 'svelte.config.* present');
    return {
      framework: 'sveltekit',
      vercelPreset: 'sveltekit',
      confidence: 0.93,
      rendering: 'hybrid',
      outputDir: vercelCfg?.outputDirectory || '.svelte-kit',
      ambiguousOutput: false,
      buildCmd: scripts.build || 'vite build',
      devCmd: scripts.dev || 'vite dev',
      installCmd,
      startCmd: scripts.preview || 'vite preview',
      evidence,
      conflicts,
      pkg,
    };
  }

  if (deps['@angular/core'] || hasAngularJson) {
    evidence.push(hasAngularJson ? 'angular.json present' : '@angular/core dependency');
    return {
      framework: 'angular',
      vercelPreset: 'angular',
      confidence: 0.92,
      rendering: 'static',
      outputDir: vercelCfg?.outputDirectory || 'dist',
      ambiguousOutput: false,
      buildCmd: scripts.build || 'ng build',
      devCmd: scripts.start || 'ng serve',
      installCmd,
      startCmd: null,
      evidence,
      conflicts,
      pkg,
    };
  }

  if (deps['vite'] || hasViteCfg) {
    if (deps['vite']) evidence.push(`package.json dependency "vite": ${deps['vite']}`);
    if (hasViteCfg) evidence.push('vite.config.* present');
    const viteCfgText =
      files['vite.config.ts']?.content || files['vite.config.js']?.content || files['vite.config.mjs']?.content || '';
    const outDirMatch = viteCfgText.match(/outDir\s*:\s*['"]([^'"]+)['"]/);
    const outputDir = vercelCfg?.outputDirectory || outDirMatch?.[1] || 'dist';

    let framework: DetectedFrameworkId = 'vite';
    let vercelPreset = 'vite';
    if (deps['react'] || Object.keys(files).some((p) => p.endsWith('.tsx') || p.endsWith('.jsx'))) {
      framework = 'vite-react';
      evidence.push('React runtime / TSX sources detected');
      if (deps['react'] && !deps['react-dom']) {
        conflicts.push('react is listed in dependencies without react-dom.');
      }
    } else if (deps['vue']) {
      framework = 'vite-vue';
      vercelPreset = 'vue';
      evidence.push('Vue dependency detected');
    } else if (deps['svelte']) {
      framework = 'vite-svelte';
      vercelPreset = 'svelte';
      evidence.push('Svelte dependency detected');
    }

    return {
      framework,
      vercelPreset,
      confidence: 0.95,
      rendering: 'static',
      outputDir,
      ambiguousOutput: false,
      buildCmd: scripts.build || vercelCfg?.buildCommand || 'vite build',
      devCmd: scripts.dev || 'vite dev',
      installCmd,
      startCmd: scripts.preview || 'vite preview',
      evidence,
      conflicts,
      pkg,
    };
  }

  if (deps['express'] || deps['fastify'] || deps['hono'] || (pkg && !hasHtml && (files['server.ts'] || files['server.js'] || files['src/index.ts']))) {
    evidence.push('Node.js HTTP server entrypoint detected without frontend index.html');
    return {
      framework: 'express-node',
      vercelPreset: null,
      confidence: 0.85,
      rendering: 'api-service',
      outputDir: vercelCfg?.outputDirectory || null,
      ambiguousOutput: !vercelCfg?.outputDirectory,
      buildCmd: scripts.build || null,
      devCmd: scripts.dev || null,
      installCmd,
      startCmd: scripts.start || 'node server.ts',
      evidence,
      conflicts,
      pkg,
    };
  }

  if (hasHtml) {
    const htmlKey = files['index.html'] ? 'index.html' : 'public/index.html';
    evidence.push(`Static HTML entrypoint "${htmlKey}" detected${pkg ? '' : ' (no package.json)'}`);
    const hasTsx = Object.keys(files).some((p) => p.endsWith('.tsx') || p.endsWith('.jsx'));
    if (hasTsx && !pkg) {
      conflicts.push('JSX/TSX source files exist alongside index.html without a package.json build setup.');
    }
    return {
      framework: 'static-html',
      vercelPreset: null,
      confidence: 0.94,
      rendering: 'static',
      outputDir: files['index.html'] ? '.' : 'public',
      ambiguousOutput: false,
      buildCmd: scripts.build || null,
      devCmd: scripts.dev || null,
      installCmd,
      startCmd: null,
      evidence,
      conflicts,
      pkg,
    };
  }

  if (Object.keys(files).some((p) => p.endsWith('.tsx') || p.endsWith('.jsx'))) {
    evidence.push('React JSX/TSX source files found without package.json or vite.config');
    return {
      framework: 'vite-react',
      vercelPreset: 'vite',
      confidence: 0.65,
      rendering: 'static',
      outputDir: null,
      ambiguousOutput: true,
      buildCmd: scripts.build || null,
      devCmd: scripts.dev || null,
      installCmd,
      startCmd: null,
      evidence,
      conflicts: ['Missing package.json and index.html; cannot confirm build output directory.'],
      pkg,
    };
  }

  return {
    framework: 'unknown',
    vercelPreset: null,
    confidence: 0.25,
    rendering: 'unknown',
    outputDir: null,
    ambiguousOutput: true,
    buildCmd: scripts.build || null,
    devCmd: scripts.dev || null,
    installCmd,
    startCmd: scripts.start || null,
    evidence: ['No recognized manifest or HTML entrypoint found.'],
    conflicts,
    pkg,
  };
}

export function detectMonorepoStructure(files: Record<string, WorkspaceFile>): {
  is_monorepo: boolean;
  workspaces: string[];
  subprojects: MonorepoSubproject[];
  ambiguous: boolean;
} {
  const rootPkg = parseJsonSafe<PackageJsonShape>(files['package.json']?.content);
  const wsList = Array.isArray(rootPkg?.workspaces)
    ? rootPkg.workspaces
    : Array.isArray(rootPkg?.workspaces?.packages)
      ? rootPkg.workspaces.packages
      : [];

  const candidateRoots = new Set<string>();
  for (const filePath of Object.keys(files)) {
    const match = filePath.match(/^((?:apps|packages|services|web|frontend|backend)\/[^/]+)\/(package\.json|index\.html)$/);
    if (match) candidateRoots.add(match[1]);
  }
  if (files['pnpm-workspace.yaml']) {
    for (const line of files['pnpm-workspace.yaml'].content.split('\n')) {
      const m = line.match(/^\s*-\s*['"]?([^'"\s*]+)['"]?/);
      if (m) candidateRoots.add(m[1].replace(/\/+$/, ''));
    }
  }

  const subprojects: MonorepoSubproject[] = [];
  for (const rootDir of [...candidateRoots].sort()) {
    const scoped = getScopedFiles(files, rootDir);
    if (Object.keys(scoped).length === 0) continue;
    const inferred = inferFromScopedFiles(scoped);
    subprojects.push({
      root_directory: rootDir,
      name: inferred.pkg?.name || rootDir.split('/').pop() || rootDir,
      framework: inferred.framework,
      has_package_json: Boolean(scoped['package.json']),
      has_index_html: Boolean(scoped['index.html'] || scoped['public/index.html']),
      output_directory: inferred.outputDir,
    });
  }

  const isMonorepo = wsList.length > 0 || Boolean(files['pnpm-workspace.yaml']) || Boolean(files['turbo.json']) || subprojects.length >= 2;
  return {
    is_monorepo: isMonorepo,
    workspaces: wsList,
    subprojects,
    ambiguous: isMonorepo && subprojects.length > 1,
  };
}

export function inspectProjectIntelligence(
  app: Pick<AccountApp, 'id' | 'name' | 'files'>,
  rootDirectory?: string,
): FrameworkInspectionReport {
  const scopedFiles = getScopedFiles(app.files, rootDirectory);
  const pm = detectPackageManager(scopedFiles);
  const inferred = inferFromScopedFiles(scopedFiles);
  const monorepo = detectMonorepoStructure(app.files);

  const missingConflicts = [...inferred.conflicts, ...pm.warnings];
  const hasTsFiles = Object.keys(scopedFiles).some((p) => p.endsWith('.ts') || p.endsWith('.tsx'));
  if (hasTsFiles && inferred.pkg && !scopedFiles['tsconfig.json']) {
    missingConflicts.push('TypeScript files exist without tsconfig.json.');
  }

  return {
    project_id: app.id,
    project_name: inferred.pkg?.name || app.name,
    framework: inferred.framework,
    vercel_framework_preset: inferred.vercelPreset,
    confidence: inferred.confidence,
    rendering_mode: inferred.rendering,
    package_manager: pm.package_manager,
    lockfile: pm.lockfile,
    lockfile_consistent: pm.consistent,
    node_engine: inferred.pkg?.engines?.node ?? null,
    install_command: inferred.installCmd,
    build_command: inferred.buildCmd,
    dev_command: inferred.devCmd,
    start_command: inferred.startCmd,
    output_directory: inferred.outputDir,
    output_directory_ambiguous: inferred.ambiguousOutput,
    scripts: inferred.pkg?.scripts ?? {},
    dependencies: inferred.pkg?.dependencies ?? {},
    dev_dependencies: inferred.pkg?.devDependencies ?? {},
    missing_or_conflicting_deps: missingConflicts,
    monorepo,
    evidence: inferred.evidence,
    capabilities: {
      can_bundle_preview: Boolean(
        scopedFiles['index.html'] ||
          scopedFiles['public/index.html'] ||
          Object.keys(scopedFiles).some((p) => /\.(tsx|jsx|ts|js)$/i.test(p)),
      ),
      can_typecheck: hasTsFiles,
      can_run_build: Boolean(
        scopedFiles['index.html'] ||
          Object.keys(scopedFiles).some((p) => /\.(tsx|jsx|ts|js)$/i.test(p)),
      ),
      deployable_to_vercel:
        inferred.framework !== 'unknown' && (!monorepo.ambiguous || Boolean(rootDirectory)),
    },
  };
}
