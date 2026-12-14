import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import type { AccountApp } from '../../../shared/types.ts';
import {
  coreState,
  incMetric,
  isSensitiveSecretFile,
  makeErrorObject,
  recordAuditEvent,
  validatePublicHttpUrl,
  withTransientRetry,
  type DeploymentRecord,
} from './contracts.ts';
import { inspectProjectIntelligence } from './framework-intel.ts';

export class ProviderHttpError extends Error {
  status: number;
  provider: 'github' | 'vercel';
  constructor(provider: 'github' | 'vercel', status: number, message: string) {
    super(message);
    this.name = 'ProviderHttpError';
    this.status = status;
    this.provider = provider;
  }
}

function ghHeaders(token: string) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'Cortex-Core-MCP/2.0',
  };
}

export async function ghListRepositories(token: string, perPage = 30) {
  const res = await fetch(
    `https://api.github.com/user/repos?sort=updated&per_page=${Math.min(100, Math.max(1, perPage))}`,
    { headers: ghHeaders(token) },
  );
  const data = (await res.json().catch(() => ([]))) as Array<{
    id?: number;
    name?: string;
    full_name?: string;
    private?: boolean;
    default_branch?: string;
    html_url?: string;
    updated_at?: string;
    description?: string | null;
  }> | { message?: string };

  if (!res.ok || !Array.isArray(data)) {
    const msg = !Array.isArray(data) ? data.message : undefined;
    throw new ProviderHttpError('github', res.status, msg || `GitHub list repositories failed (${res.status})`);
  }
  return data.map((r) => ({
    id: r.id,
    name: r.name,
    full_name: r.full_name,
    private: Boolean(r.private),
    default_branch: r.default_branch || 'main',
    html_url: r.html_url,
    updated_at: r.updated_at,
    description: r.description ?? '',
  }));
}

export async function ghCreateRepository(
  token: string,
  name: string,
  opts?: { description?: string; visibility?: 'public' | 'private'; autoInit?: boolean },
) {
  const res = await fetch('https://api.github.com/user/repos', {
    method: 'POST',
    headers: ghHeaders(token),
    body: JSON.stringify({
      name,
      description: opts?.description || 'Managed by Cortex Core MCP',
      private: opts?.visibility === 'private',
      auto_init: opts?.autoInit !== false,
    }),
  });
  const json = (await res.json().catch(() => ({}))) as {
    id?: number;
    name?: string;
    full_name?: string;
    html_url?: string;
    clone_url?: string;
    default_branch?: string;
    private?: boolean;
    message?: string;
  };
  if (!res.ok || !json.html_url) {
    throw new ProviderHttpError('github', res.status, json.message || `GitHub create repository failed (${res.status})`);
  }
  return {
    id: json.id,
    name: json.name,
    full_name: json.full_name,
    repo_url: json.html_url,
    clone_url: json.clone_url,
    default_branch: json.default_branch || 'main',
    private: Boolean(json.private),
  };
}

export async function ghGetRepositoryStatus(token: string, ownerRepo: string, branch?: string) {
  const repoRes = await fetch(`https://api.github.com/repos/${ownerRepo}`, {
    headers: ghHeaders(token),
  });
  const repo = (await repoRes.json().catch(() => ({}))) as {
    full_name?: string;
    default_branch?: string;
    private?: boolean;
    html_url?: string;
    open_issues_count?: number;
    message?: string;
  };
  if (!repoRes.ok || !repo.full_name) {
    throw new ProviderHttpError('github', repoRes.status, repo.message || `Repository not found: ${ownerRepo}`);
  }
  const targetBranch = branch || repo.default_branch || 'main';
  const [branchesRes, commitsRes] = await Promise.all([
    fetch(`https://api.github.com/repos/${ownerRepo}/branches?per_page=20`, { headers: ghHeaders(token) }),
    fetch(`https://api.github.com/repos/${ownerRepo}/commits?sha=${encodeURIComponent(targetBranch)}&per_page=5`, {
      headers: ghHeaders(token),
    }),
  ]);
  const branches = (await branchesRes.json().catch(() => ([]))) as Array<{ name?: string; protected?: boolean }>;
  const commits = (await commitsRes.json().catch(() => ([]))) as Array<{
    sha?: string;
    commit?: { message?: string; author?: { name?: string; date?: string } };
  }>;

  return {
    full_name: repo.full_name,
    html_url: repo.html_url,
    private: Boolean(repo.private),
    default_branch: repo.default_branch || 'main',
    active_branch: targetBranch,
    branches: Array.isArray(branches) ? branches.map((b) => ({ name: b.name, protected: Boolean(b.protected) })) : [],
    recent_commits: Array.isArray(commits)
      ? commits.map((c) => ({
          sha: c.sha?.slice(0, 7),
          message: c.commit?.message,
          author: c.commit?.author?.name,
          date: c.commit?.author?.date,
        }))
      : [],
  };
}

export async function ghCreateBranch(token: string, ownerRepo: string, newBranch: string, fromBranch?: string) {
  const repoStatus = await ghGetRepositoryStatus(token, ownerRepo, fromBranch);
  const baseBranch = fromBranch || repoStatus.default_branch;
  const refRes = await fetch(
    `https://api.github.com/repos/${ownerRepo}/git/ref/heads/${encodeURIComponent(baseBranch)}`,
    { headers: ghHeaders(token) },
  );
  const refJson = (await refRes.json().catch(() => ({}))) as { object?: { sha?: string }; message?: string };
  if (!refRes.ok || !refJson.object?.sha) {
    throw new ProviderHttpError('github', refRes.status, refJson.message || `Base branch "${baseBranch}" not found`);
  }
  const createRes = await fetch(`https://api.github.com/repos/${ownerRepo}/git/refs`, {
    method: 'POST',
    headers: ghHeaders(token),
    body: JSON.stringify({
      ref: `refs/heads/${newBranch}`,
      sha: refJson.object.sha,
    }),
  });
  const created = (await createRes.json().catch(() => ({}))) as { ref?: string; message?: string };
  if (!createRes.ok) {
    throw new ProviderHttpError('github', createRes.status, created.message || `Failed to create branch "${newBranch}"`);
  }
  return { owner_repo: ownerRepo, branch: newBranch, from_branch: baseBranch, sha: refJson.object.sha };
}

export async function ghGetGitDiffVsProject(
  token: string,
  ownerRepo: string,
  app: Pick<AccountApp, 'files'>,
  branch?: string,
) {
  const status = await ghGetRepositoryStatus(token, ownerRepo, branch);
  const targetBranch = branch || status.default_branch;
  const treeRes = await fetch(
    `https://api.github.com/repos/${ownerRepo}/git/trees/${encodeURIComponent(targetBranch)}?recursive=1`,
    { headers: ghHeaders(token) },
  );
  const treeJson = (await treeRes.json().catch(() => ({}))) as {
    tree?: Array<{ path?: string; type?: string; sha?: string }>;
    message?: string;
  };
  if (!treeRes.ok || !Array.isArray(treeJson.tree)) {
    throw new ProviderHttpError('github', treeRes.status, treeJson.message || `Unable to fetch Git tree for ${ownerRepo}@${targetBranch}`);
  }

  const remoteShas = new Map<string, string>();
  for (const item of treeJson.tree) {
    if (item.type === 'blob' && item.path && item.sha) {
      remoteShas.set(item.path, item.sha);
    }
  }

  const added: string[] = [];
  const modified: string[] = [];
  const unchanged: string[] = [];
  const ignoredSensitive: string[] = [];

  for (const [filePath, file] of Object.entries(app.files)) {
    if (isSensitiveSecretFile(filePath)) {
      ignoredSensitive.push(filePath);
      continue;
    }
    const contentBuf = Buffer.from(file.content, 'utf8');
    const gitHeader = `blob ${contentBuf.length}\0`;
    const localSha = createHash('sha1')
      .update(gitHeader)
      .update(contentBuf)
      .digest('hex');
    const remoteSha = remoteShas.get(filePath);
    if (!remoteSha) added.push(filePath);
    else if (remoteSha !== localSha) modified.push(filePath);
    else unchanged.push(filePath);
  }

  const remoteOnly = [...remoteShas.keys()].filter((p) => !app.files[p]).sort();

  return {
    owner_repo: ownerRepo,
    branch: targetBranch,
    added: added.sort(),
    modified: modified.sort(),
    unchanged_count: unchanged.length,
    remote_only: remoteOnly.slice(0, 50),
    blocked_sensitive_files: ignoredSensitive,
  };
}

export async function ghCommitAndPushChanges(params: {
  token: string;
  ownerRepo: string;
  app: Pick<AccountApp, 'files'>;
  branch?: string;
  commitMessage: string;
  selectedPaths?: string[];
}) {
  const headers = ghHeaders(params.token);
  const status = await ghGetRepositoryStatus(params.token, params.ownerRepo, params.branch);
  const branch = params.branch || status.default_branch;

  const refRes = await fetch(
    `https://api.github.com/repos/${params.ownerRepo}/git/ref/heads/${encodeURIComponent(branch)}`,
    { headers },
  );
  const refData = (await refRes.json().catch(() => ({}))) as { object?: { sha?: string }; message?: string };
  const baseCommitSha = refData.object?.sha;
  if (!refRes.ok || !baseCommitSha) {
    throw new ProviderHttpError('github', refRes.status, refData.message || `Could not resolve branch heads/${branch}`);
  }

  const baseCommitRes = await fetch(
    `https://api.github.com/repos/${params.ownerRepo}/git/commits/${baseCommitSha}`,
    { headers },
  );
  const baseCommitJson = (await baseCommitRes.json().catch(() => ({}))) as { tree?: { sha?: string } };
  const baseTreeSha = baseCommitJson.tree?.sha;

  const allowSet = params.selectedPaths?.length ? new Set(params.selectedPaths) : null;
  const skippedSecrets: string[] = [];
  const treeItems: Array<{ path: string; mode: '100644'; type: 'blob'; sha: string }> = [];

  for (const file of Object.values(params.app.files)) {
    const clean = file.path.replace(/^\/+/, '');
    if (allowSet && !allowSet.has(clean)) continue;
    if (isSensitiveSecretFile(clean)) {
      skippedSecrets.push(clean);
      continue;
    }
    const blobRes = await fetch(`https://api.github.com/repos/${params.ownerRepo}/git/blobs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ content: file.content, encoding: 'utf-8' }),
    });
    const blobJson = (await blobRes.json().catch(() => ({}))) as { sha?: string; message?: string };
    if (!blobRes.ok || !blobJson.sha) {
      throw new ProviderHttpError('github', blobRes.status, blobJson.message || `Failed to create blob for ${clean}`);
    }
    treeItems.push({ path: clean, mode: '100644', type: 'blob', sha: blobJson.sha });
  }

  if (treeItems.length === 0) {
    throw new Error('No non-secret workspace files selected to commit.');
  }

  const treeRes = await fetch(`https://api.github.com/repos/${params.ownerRepo}/git/trees`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...(baseTreeSha ? { base_tree: baseTreeSha } : {}), tree: treeItems }),
  });
  const treeJson = (await treeRes.json().catch(() => ({}))) as { sha?: string; message?: string };
  if (!treeRes.ok || !treeJson.sha) {
    throw new ProviderHttpError('github', treeRes.status, treeJson.message || 'Failed to create Git tree');
  }

  const commitRes = await fetch(`https://api.github.com/repos/${params.ownerRepo}/git/commits`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      message: params.commitMessage || 'chore: update project via Cortex Core',
      tree: treeJson.sha,
      parents: [baseCommitSha],
    }),
  });
  const commitJson = (await commitRes.json().catch(() => ({}))) as {
    sha?: string;
    html_url?: string;
    message?: string;
  };
  if (!commitRes.ok || !commitJson.sha) {
    throw new ProviderHttpError('github', commitRes.status, commitJson.message || 'Failed to create Git commit');
  }

  const updateRes = await fetch(
    `https://api.github.com/repos/${params.ownerRepo}/git/refs/heads/${encodeURIComponent(branch)}`,
    {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ sha: commitJson.sha, force: false }),
    },
  );
  if (!updateRes.ok) {
    const err = (await updateRes.json().catch(() => ({}))) as { message?: string };
    throw new ProviderHttpError('github', updateRes.status, err.message || 'Failed to fast-forward branch ref (possible merge conflict)');
  }

  return {
    owner_repo: params.ownerRepo,
    branch,
    commit_sha: commitJson.sha,
    commit_url: commitJson.html_url || `https://github.com/${params.ownerRepo}/commit/${commitJson.sha}`,
    committed_files: treeItems.length,
    skipped_secret_files: skippedSecrets,
  };
}

const BINARY_OR_IGNORED_EXT_RE = /\.(png|jpg|jpeg|gif|webp|avif|ico|woff2?|ttf|eot|otf|pdf|zip|tar|gz|tgz|br|wasm|exe|dll|so|dylib|mp3|mp4|webm|mov|pyc|class)$/i;
const MAX_IMPORT_FILE_BYTES = 512_000;

function isIgnoredRepoPath(p: string): boolean {
  const clean = p.replace(/^\/+/, '');
  return (
    !clean ||
    clean.startsWith('node_modules/') ||
    clean.includes('/node_modules/') ||
    clean.startsWith('.git/') ||
    clean.includes('/.git/') ||
    clean.startsWith('dist/') ||
    clean.startsWith('.next/') ||
    BINARY_OR_IGNORED_EXT_RE.test(clean)
  );
}

function scoreRepoFilePriority(filePath: string): number {
  const lower = filePath.toLowerCase();
  if (/^(package\.json|tsconfig.*\.json|vite\.config\..+|vercel\.json|next\.config\..+|index\.html)$/.test(lower)) {
    return 0;
  }
  if (/^src\/(main|index|app)\.(tsx?|jsx?)$/.test(lower) || /^(app|pages)\/_?(app|layout|page|index)\.(tsx?|jsx?)$/.test(lower)) {
    return 1;
  }
  if (!lower.includes('/')) return 2; // other root files
  if (lower.startsWith('src/') || lower.startsWith('app/') || lower.startsWith('server/') || lower.startsWith('shared/') || lower.startsWith('api/')) {
    return 3;
  }
  if (lower.startsWith('public/') || lower.startsWith('docs/')) return 5;
  return 4;
}

function extractTextFilesFromTarGz(
  tarGzBuf: Buffer,
  maxFiles: number,
): { files: Record<string, string>; skipped: Array<{ path: string; reason: string }>; totalEntries: number; truncated: boolean } {
  const tar = gunzipSync(tarGzBuf);
  const candidates: Array<{ path: string; content: string }> = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  let totalEntries = 0;
  let nextPaxPath: string | null = null;
  let nextLongLinkPath: string | null = null;
  let offset = 0;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((b) => b === 0)) break;

    const rawSize = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = rawSize ? parseInt(rawSize, 8) : 0;
    const typeFlag = String.fromCharCode(header[156] || 0);
    const dataEnd = offset + size;
    const paddedBlocks = Math.ceil(size / 512) * 512;

    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const rawPrefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    let fullPath = nextLongLinkPath || nextPaxPath || (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    nextLongLinkPath = null;
    nextPaxPath = null;

    if (typeFlag === 'L' && dataEnd <= tar.length) {
      nextLongLinkPath = tar.subarray(offset, dataEnd).toString('utf8').replace(/\0+$/, '');
      offset += paddedBlocks;
      continue;
    }
    if (typeFlag === 'x' && dataEnd <= tar.length) {
      const paxText = tar.subarray(offset, dataEnd).toString('utf8');
      for (const line of paxText.split('\n')) {
        const eqIdx = line.indexOf(' path=');
        if (eqIdx !== -1) {
          nextPaxPath = line.slice(eqIdx + 6);
          break;
        }
      }
      offset += paddedBlocks;
      continue;
    }
    if (typeFlag !== '0' && typeFlag !== '\0') {
      offset += paddedBlocks;
      continue;
    }

    // Strip GitHub's single top-level `<owner>-<repo>-<sha>/` folder prefix
    const slashIdx = fullPath.indexOf('/');
    const relPath = slashIdx >= 0 ? fullPath.slice(slashIdx + 1).replace(/^\.\//, '') : fullPath;
    if (!relPath || relPath === 'pax_global_header') {
      offset += paddedBlocks;
      continue;
    }

    totalEntries++;
    if (isIgnoredRepoPath(relPath)) {
      skipped.push({ path: relPath, reason: 'ignored_or_binary' });
      offset += paddedBlocks;
      continue;
    }
    if (size > MAX_IMPORT_FILE_BYTES || dataEnd > tar.length) {
      skipped.push({ path: relPath, reason: 'exceeds_512kb_limit' });
      offset += paddedBlocks;
      continue;
    }

    const slice = tar.subarray(offset, dataEnd);
    // Quick binary check: reject null bytes
    if (slice.includes(0)) {
      skipped.push({ path: relPath, reason: 'binary_content' });
      offset += paddedBlocks;
      continue;
    }

    candidates.push({ path: relPath, content: slice.toString('utf8') });
    offset += paddedBlocks;
  }

  candidates.sort((a, b) => {
    const diff = scoreRepoFilePriority(a.path) - scoreRepoFilePriority(b.path);
    return diff !== 0 ? diff : a.path.localeCompare(b.path);
  });

  const selected = candidates.slice(0, maxFiles);
  const files: Record<string, string> = {};
  for (const item of selected) {
    files[item.path] = item.content;
  }
  const truncatedByCap = candidates.length > selected.length;
  for (const omitted of candidates.slice(maxFiles)) {
    skipped.push({ path: omitted.path, reason: 'max_files_limit' });
  }

  return { files, skipped, totalEntries, truncated: truncatedByCap };
}

export async function ghPullOrImportRepository(params: {
  token: string;
  ownerRepo: string;
  branch?: string;
  maxFiles?: number;
}): Promise<{
  branch: string;
  files: Record<string, string>;
  truncated: boolean;
  total_repo_files: number;
  eligible_files: number;
  imported_count: number;
  omitted_files: string[];
  skipped_files: Array<{ path: string; reason: string }>;
}> {
  const headers = ghHeaders(params.token);
  const status = await ghGetRepositoryStatus(params.token, params.ownerRepo, params.branch);
  const branch = params.branch || status.default_branch;
  const maxFiles = Math.min(1500, Math.max(1, params.maxFiles ?? 500));

  const treeRes = await fetch(
    `https://api.github.com/repos/${params.ownerRepo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    { headers },
  );
  const treeJson = (await treeRes.json().catch(() => ({}))) as {
    tree?: Array<{ path?: string; type?: string; sha?: string; size?: number }>;
    truncated?: boolean;
    message?: string;
  };
  if (!treeRes.ok || !Array.isArray(treeJson.tree)) {
    throw new ProviderHttpError('github', treeRes.status, treeJson.message || 'Unable to read repository file tree');
  }

  const allBlobNodes = treeJson.tree.filter((n) => n.type === 'blob' && Boolean(n.path));
  const skippedFiles: Array<{ path: string; reason: string }> = [];
  const eligibleNodes: Array<{ path: string; sha: string; size?: number }> = [];

  for (const n of allBlobNodes) {
    const p = n.path!;
    if (isIgnoredRepoPath(p)) {
      skippedFiles.push({ path: p, reason: 'ignored_or_binary' });
      continue;
    }
    if ((n.size ?? 0) > MAX_IMPORT_FILE_BYTES) {
      skippedFiles.push({ path: p, reason: 'exceeds_512kb_limit' });
      continue;
    }
    if (!n.sha) continue;
    eligibleNodes.push({ path: p, sha: n.sha, size: n.size });
  }

  // Sort eligible files so configs, entrypoints, and src/* are ALWAYS prioritized first
  eligibleNodes.sort((a, b) => {
    const diff = scoreRepoFilePriority(a.path) - scoreRepoFilePriority(b.path);
    return diff !== 0 ? diff : a.path.localeCompare(b.path);
  });

  // Fast single-request tarball path for larger repositories (> 35 eligible files or truncated git tree)
  if (eligibleNodes.length > 35 || treeJson.truncated) {
    try {
      const tarballRes = await fetch(
        `https://api.github.com/repos/${params.ownerRepo}/tarball/${encodeURIComponent(branch)}`,
        {
          headers: {
            Authorization: `Bearer ${params.token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'Cortex-Core-MCP/2.0',
          },
          redirect: 'follow',
        },
      );
      if (tarballRes.ok) {
        const tarBuf = Buffer.from(await tarballRes.arrayBuffer());
        const extracted = extractTextFilesFromTarGz(tarBuf, maxFiles);
        const importedCount = Object.keys(extracted.files).length;
        if (importedCount > 0) {
          const omitted = extracted.skipped
            .filter((s) => s.reason === 'max_files_limit')
            .map((s) => s.path);
          return {
            branch,
            files: extracted.files,
            truncated: extracted.truncated,
            total_repo_files: extracted.totalEntries,
            eligible_files: importedCount + omitted.length,
            imported_count: importedCount,
            omitted_files: omitted.slice(0, 100),
            skipped_files: extracted.skipped.slice(0, 100),
          };
        }
      }
    } catch {
      // Fall back seamlessly to Git Blobs API below
    }
  }

  const selectedNodes = eligibleNodes.slice(0, maxFiles);
  const omittedByCap = eligibleNodes.slice(maxFiles).map((n) => n.path);
  for (const p of omittedByCap) {
    skippedFiles.push({ path: p, reason: 'max_files_limit' });
  }

  const files: Record<string, string> = {};
  const failedBlobs: string[] = [];
  const CONCURRENCY = 16;

  for (let i = 0; i < selectedNodes.length; i += CONCURRENCY) {
    const batch = selectedNodes.slice(i, i + CONCURRENCY);
    await Promise.all(
      batch.map(async (item) => {
        try {
          const blobRes = await fetch(
            `https://api.github.com/repos/${params.ownerRepo}/git/blobs/${item.sha}`,
            { headers },
          );
          const blobJson = (await blobRes.json().catch(() => ({}))) as { content?: string; encoding?: string };
          if (blobRes.ok && typeof blobJson.content === 'string') {
            const decoded =
              blobJson.encoding === 'base64'
                ? Buffer.from(blobJson.content.replace(/\n/g, ''), 'base64').toString('utf8')
                : blobJson.content;
            if (!decoded.includes('\0')) {
              files[item.path] = decoded;
            } else {
              skippedFiles.push({ path: item.path, reason: 'binary_content' });
            }
          } else {
            failedBlobs.push(item.path);
            skippedFiles.push({ path: item.path, reason: `blob_http_${blobRes.status}` });
          }
        } catch {
          failedBlobs.push(item.path);
          skippedFiles.push({ path: item.path, reason: 'blob_fetch_error' });
        }
      }),
    );
  }

  const omittedFiles = [...omittedByCap, ...failedBlobs];
  return {
    branch,
    files,
    truncated: Boolean(treeJson.truncated) || omittedFiles.length > 0,
    total_repo_files: allBlobNodes.length,
    eligible_files: eligibleNodes.length,
    imported_count: Object.keys(files).length,
    omitted_files: omittedFiles.slice(0, 100),
    skipped_files: skippedFiles.slice(0, 100),
  };
}

export async function ghCompareCommits(token: string, ownerRepo: string, base: string, head: string) {
  const res = await fetch(
    `https://api.github.com/repos/${ownerRepo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
    { headers: ghHeaders(token) },
  );
  const json = (await res.json().catch(() => ({}))) as {
    status?: string;
    ahead_by?: number;
    behind_by?: number;
    total_commits?: number;
    html_url?: string;
    files?: Array<{ filename?: string; status?: string; additions?: number; deletions?: number }>;
    message?: string;
  };
  if (!res.ok) {
    throw new ProviderHttpError('github', res.status, json.message || `GitHub compare failed (${res.status})`);
  }
  return {
    status: json.status,
    ahead_by: json.ahead_by,
    behind_by: json.behind_by,
    total_commits: json.total_commits,
    html_url: json.html_url,
    files: (json.files ?? []).slice(0, 50),
  };
}

export async function ghCreatePullRequest(params: {
  token: string;
  ownerRepo: string;
  title: string;
  head: string;
  base?: string;
  body?: string;
}) {
  const res = await fetch(`https://api.github.com/repos/${params.ownerRepo}/pulls`, {
    method: 'POST',
    headers: ghHeaders(params.token),
    body: JSON.stringify({
      title: params.title,
      head: params.head,
      base: params.base || 'main',
      body: params.body || '',
    }),
  });
  const json = (await res.json().catch(() => ({}))) as {
    number?: number;
    html_url?: string;
    state?: string;
    message?: string;
  };
  if (!res.ok || !json.html_url) {
    throw new ProviderHttpError('github', res.status, json.message || `Failed to create pull request (${res.status})`);
  }
  return { number: json.number, url: json.html_url, state: json.state };
}

export async function ghGetPullRequest(token: string, ownerRepo: string, pullNumber: number) {
  const res = await fetch(`https://api.github.com/repos/${ownerRepo}/pulls/${pullNumber}`, {
    headers: ghHeaders(token),
  });
  const json = (await res.json().catch(() => ({}))) as {
    number?: number;
    title?: string;
    state?: string;
    mergeable?: boolean | null;
    mergeable_state?: string;
    html_url?: string;
    changed_files?: number;
    message?: string;
  };
  if (!res.ok) throw new ProviderHttpError('github', res.status, json.message || `PR #${pullNumber} not found`);
  return {
    number: json.number,
    title: json.title,
    state: json.state,
    mergeable: json.mergeable,
    mergeable_state: json.mergeable_state,
    changed_files: json.changed_files,
    url: json.html_url,
  };
}

export async function ghListIssues(token: string, ownerRepo: string, state: 'open' | 'closed' | 'all' = 'open') {
  const res = await fetch(`https://api.github.com/repos/${ownerRepo}/issues?state=${state}&per_page=25`, {
    headers: ghHeaders(token),
  });
  const json = (await res.json().catch(() => ([]))) as Array<{
    number?: number;
    title?: string;
    state?: string;
    html_url?: string;
    pull_request?: unknown;
  }> | { message?: string };
  if (!res.ok || !Array.isArray(json)) {
    throw new ProviderHttpError('github', res.status, (!Array.isArray(json) ? json.message : undefined) || `Failed to list issues (${res.status})`);
  }
  return json
    .filter((i) => !i.pull_request)
    .map((i) => ({ number: i.number, title: i.title, state: i.state, url: i.html_url }));
}

export async function ghGetCiStatus(token: string, ownerRepo: string, ref = 'main') {
  const [runsRes, checksRes] = await Promise.all([
    fetch(`https://api.github.com/repos/${ownerRepo}/actions/runs?per_page=8`, { headers: ghHeaders(token) }),
    fetch(`https://api.github.com/repos/${ownerRepo}/commits/${encodeURIComponent(ref)}/check-runs`, {
      headers: ghHeaders(token),
    }),
  ]);
  const runsJson = (await runsRes.json().catch(() => ({}))) as {
    workflow_runs?: Array<{ id?: number; name?: string; status?: string; conclusion?: string; html_url?: string }>;
  };
  const checksJson = (await checksRes.json().catch(() => ({}))) as {
    check_runs?: Array<{ name?: string; status?: string; conclusion?: string; html_url?: string }>;
  };
  return {
    workflow_runs: (runsJson.workflow_runs ?? []).map((r) => ({
      id: r.id,
      name: r.name,
      status: r.status,
      conclusion: r.conclusion,
      url: r.html_url,
    })),
    check_runs: (checksJson.check_runs ?? []).map((c) => ({
      name: c.name,
      status: c.status,
      conclusion: c.conclusion,
      url: c.html_url,
    })),
  };
}

// ============================================================================
// Vercel Deployment Adapter
// ============================================================================

export interface NormalizedDeploymentConfig {
  provider: 'vercel';
  project_id: string;
  project_name: string;
  framework: string | null;
  root_directory: string | null;
  install_command: string | null;
  build_command: string | null;
  output_directory: string | null;
  development_command: string | null;
  runtime: string;
  environment_scope: 'development' | 'preview' | 'production';
  deployment_target: 'preview' | 'production';
  region: string | null;
  auto_detection: boolean;
  warnings: string[];
  ambiguous: boolean;
  candidate_roots?: string[];
}

export function prepareNormalizedDeploymentConfig(
  app: Pick<AccountApp, 'id' | 'name' | 'files'>,
  overrides?: Partial<{
    project_name: string;
    root_directory: string;
    install_command: string;
    build_command: string;
    output_directory: string;
    deployment_target: 'preview' | 'production';
    environment_scope: 'development' | 'preview' | 'production';
    region: string;
    auto_detection: boolean;
  }>,
): NormalizedDeploymentConfig {
  const report = inspectProjectIntelligence(app, overrides?.root_directory);
  const projectSlug =
    String(overrides?.project_name || app.name || app.id)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 52) || app.id.toLowerCase();

  const warnings: string[] = [...report.missing_or_conflicting_deps];
  const ambiguousMonorepo = report.monorepo.ambiguous && !overrides?.root_directory;
  if (ambiguousMonorepo) {
    warnings.push(
      `Monorepo detected with ${report.monorepo.subprojects.length} subprojects (${report.monorepo.subprojects.map((s) => s.root_directory).join(', ')}). Specify root_directory before deploying.`,
    );
  }
  if (report.output_directory_ambiguous && !overrides?.output_directory) {
    warnings.push('Output directory could not be inferred with certainty from project files.');
  }

  return {
    provider: 'vercel',
    project_id: app.id,
    project_name: projectSlug,
    framework: report.vercel_framework_preset,
    root_directory: overrides?.root_directory || null,
    install_command: overrides?.install_command ?? report.install_command,
    build_command: overrides?.build_command ?? report.build_command,
    output_directory: overrides?.output_directory ?? report.output_directory,
    development_command: report.dev_command,
    runtime: report.node_engine || `nodejs (${process.version})`,
    environment_scope: overrides?.environment_scope || (overrides?.deployment_target === 'preview' ? 'preview' : 'production'),
    deployment_target: overrides?.deployment_target || 'production',
    region: overrides?.region || null,
    auto_detection: overrides?.auto_detection ?? false,
    warnings,
    ambiguous: ambiguousMonorepo,
    ...(ambiguousMonorepo
      ? { candidate_roots: report.monorepo.subprojects.map((s) => s.root_directory) }
      : {}),
  };
}

function normalizeVercelReadyState(raw: string | undefined): DeploymentRecord['status'] {
  const upper = (raw || '').toUpperCase();
  if (upper === 'QUEUED' || upper === 'INITIALIZING') return 'queued';
  if (upper === 'BUILDING') return 'building';
  if (upper === 'READY') return 'ready';
  if (upper === 'ERROR') return 'failed';
  if (upper === 'CANCELED' || upper === 'CANCELLED') return 'cancelled';
  return 'unknown';
}

const idempotencyCache = new Map<string, DeploymentRecord>();

export async function vercelDeployProjectNormalized(params: {
  uid: string;
  vercelToken: string;
  teamId?: string;
  app: AccountApp;
  config: NormalizedDeploymentConfig;
  idempotencyKey?: string;
}): Promise<DeploymentRecord> {
  if (params.idempotencyKey && idempotencyCache.has(`${params.uid}:${params.idempotencyKey}`)) {
    return idempotencyCache.get(`${params.uid}:${params.idempotencyKey}`) as DeploymentRecord;
  }

  const startedAt = Date.now();
  const cleanRoot = params.config.root_directory
    ? params.config.root_directory.replace(/^\/+|\/+$/g, '')
    : '';

  const filesPayload: Array<{ file: string; data: string }> = [];
  for (const f of Object.values(params.app.files)) {
    const cleanPath = f.path.replace(/^\/+/, '');
    if (isSensitiveSecretFile(cleanPath)) continue;
    if (cleanRoot) {
      if (!cleanPath.startsWith(`${cleanRoot}/`)) continue;
      filesPayload.push({ file: cleanPath.slice(cleanRoot.length + 1), data: f.content });
    } else {
      filesPayload.push({ file: cleanPath, data: f.content });
    }
  }

  if (filesPayload.length === 0) {
    throw new Error(
      cleanRoot
        ? `No deployable files found under root_directory "${cleanRoot}".`
        : 'No deployable non-secret files found in project.',
    );
  }

  const projectSettings: Record<string, unknown> = {};
  if (!params.config.auto_detection) {
    projectSettings.framework = params.config.framework ?? null;
  }
  if (params.config.framework && params.config.build_command) {
    projectSettings.buildCommand = params.config.build_command;
  }
  if (params.config.framework && params.config.install_command) {
    projectSettings.installCommand = params.config.install_command;
  }
  if (params.config.output_directory && params.config.output_directory !== '.') {
    projectSettings.outputDirectory = params.config.output_directory;
  }

  const body: Record<string, unknown> = {
    name: params.config.project_name,
    files: filesPayload,
    ...(params.config.deployment_target === 'production' ? { target: 'production' } : {}),
    ...(Object.keys(projectSettings).length > 0 ? { projectSettings } : {}),
  };

  const qs = params.teamId ? `?teamId=${encodeURIComponent(params.teamId)}` : '';
  const data = await withTransientRetry(async () => {
    const res = await fetch(`https://api.vercel.com/v13/deployments${qs}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.vercelToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as {
      id?: string;
      url?: string;
      inspectorUrl?: string;
      name?: string;
      readyState?: string;
      error?: { message?: string; code?: string };
    };
    if (res.status === 429 || res.status >= 500) {
      incMetric('provider_request_errors_total', 1);
      throw new Error(`${res.status}: ${json.error?.message || 'Vercel transient error'}`);
    }
    if (!res.ok || !json.url) {
      incMetric('provider_request_errors_total', 1);
      throw new ProviderHttpError('vercel', res.status, json.error?.message || `Vercel deployment failed (HTTP ${res.status})`);
    }
    return json;
  });

  const deploymentUrl = data.url!.startsWith('http') ? data.url! : `https://${data.url!}`;
  const status = normalizeVercelReadyState(data.readyState);
  const record: DeploymentRecord = {
    deployment_id: data.id || `dpl_${Date.now()}`,
    provider: 'vercel',
    project_id: params.app.id,
    project_name: data.name || params.config.project_name,
    target: params.config.deployment_target,
    status,
    deployment_url: deploymentUrl,
    inspect_url: data.inspectorUrl || 'https://vercel.com/dashboard',
    framework: params.config.framework || 'static',
    created_at: startedAt,
    duration_ms: Date.now() - startedAt,
    uid: params.uid,
  };

  const existing = coreState.deployments.get(params.uid) ?? [];
  coreState.deployments.set(params.uid, [record, ...existing].slice(0, 50));
  if (params.idempotencyKey) {
    idempotencyCache.set(`${params.uid}:${params.idempotencyKey}`, record);
  }
  incMetric('deployment_duration_ms', record.duration_ms ?? 0);
  if (status === 'failed') incMetric('deployment_failures_total', 1);
  else if (status === 'ready') incMetric('deployment_success_total', 1);

  recordAuditEvent(params.uid, `deploy.${record.target}`, record.project_name, 'success', {
    environment: record.target,
    detail: `deployment_id=${record.deployment_id}; state=${record.status}; url=${record.deployment_url}`,
  });

  return record;
}

export async function vercelGetDeploymentStatusReal(
  vercelToken: string,
  deploymentId: string,
  teamId?: string,
) {
  const qs = teamId ? `?teamId=${encodeURIComponent(teamId)}` : '';
  const res = await fetch(`https://api.vercel.com/v13/deployments/${encodeURIComponent(deploymentId)}${qs}`, {
    headers: { Authorization: `Bearer ${vercelToken}`, Accept: 'application/json' },
  });
  const json = (await res.json().catch(() => ({}))) as {
    id?: string;
    name?: string;
    url?: string;
    readyState?: string;
    inspectorUrl?: string;
    errorMessage?: string;
    errorCode?: string;
    createdAt?: number;
    ready?: number;
    error?: { message?: string };
  };
  if (!res.ok) {
    throw new ProviderHttpError('vercel', res.status, json.error?.message || `Unable to fetch deployment status (${res.status})`);
  }
  const normalized = normalizeVercelReadyState(json.readyState);
  return {
    deployment_id: json.id || deploymentId,
    project_name: json.name,
    status: normalized,
    provider_state: json.readyState || 'UNKNOWN',
    deployment_url: json.url ? (json.url.startsWith('http') ? json.url : `https://${json.url}`) : null,
    inspect_url: json.inspectorUrl || null,
    error_code: json.errorCode || null,
    error_message: json.errorMessage || null,
    retryable: normalized === 'failed' && /timeout|rate|network|5\d\d/i.test(json.errorMessage || ''),
    created_at: json.createdAt,
    ready_at: json.ready,
  };
}

export async function vercelGetDeploymentLogsReal(
  vercelToken: string,
  deploymentId: string,
  teamId?: string,
  limit = 80,
) {
  const qs = teamId ? `?teamId=${encodeURIComponent(teamId)}&limit=${limit}` : `?limit=${limit}`;
  const res = await fetch(
    `https://api.vercel.com/v2/deployments/${encodeURIComponent(deploymentId)}/events${qs}`,
    { headers: { Authorization: `Bearer ${vercelToken}`, Accept: 'application/json' } },
  );
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new ProviderHttpError('vercel', res.status, err.error?.message || `Failed to fetch Vercel deployment logs (${res.status})`);
  }
  const text = await res.text();
  let events: Array<{ type?: string; created?: number; payload?: { text?: string }; text?: string }> = [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) events = parsed;
  } catch {
    events = text
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as { type?: string; created?: number; payload?: { text?: string }; text?: string };
        } catch {
          return { text: line };
        }
      });
  }
  return events.slice(-limit).map((e) => ({
    timestamp: e.created || Date.now(),
    type: e.type || 'stdout',
    text: e.payload?.text || e.text || '',
  }));
}

export async function vercelListDeploymentsReal(
  vercelToken: string,
  teamId?: string,
  projectIdOrName?: string,
  limit = 15,
) {
  const qs = new URLSearchParams({ limit: String(Math.min(50, Math.max(1, limit))) });
  if (teamId) qs.set('teamId', teamId);
  if (projectIdOrName) qs.set('app', projectIdOrName);
  const res = await fetch(`https://api.vercel.com/v6/deployments?${qs.toString()}`, {
    headers: { Authorization: `Bearer ${vercelToken}`, Accept: 'application/json' },
  });
  const json = (await res.json().catch(() => ({}))) as {
    deployments?: Array<{
      uid?: string;
      name?: string;
      url?: string;
      state?: string;
      target?: string | null;
      created?: number;
      inspectorUrl?: string;
    }>;
    error?: { message?: string };
  };
  if (!res.ok) {
    throw new ProviderHttpError('vercel', res.status, json.error?.message || `Failed to list Vercel deployments (${res.status})`);
  }
  return (json.deployments ?? []).map((d) => ({
    deployment_id: d.uid,
    project_name: d.name,
    status: normalizeVercelReadyState(d.state),
    target: d.target || 'preview',
    deployment_url: d.url ? `https://${d.url}` : null,
    inspect_url: d.inspectorUrl,
    created_at: d.created,
  }));
}

export async function vercelCancelDeploymentReal(vercelToken: string, deploymentId: string, teamId?: string) {
  const qs = teamId ? `?teamId=${encodeURIComponent(teamId)}` : '';
  const res = await fetch(
    `https://api.vercel.com/v12/deployments/${encodeURIComponent(deploymentId)}/cancel${qs}`,
    { method: 'PATCH', headers: { Authorization: `Bearer ${vercelToken}` } },
  );
  const json = (await res.json().catch(() => ({}))) as { id?: string; readyState?: string; error?: { message?: string } };
  if (!res.ok) throw new ProviderHttpError('vercel', res.status, json.error?.message || `Cancel deployment failed (${res.status})`);
  return { deployment_id: json.id || deploymentId, status: normalizeVercelReadyState(json.readyState || 'CANCELED') };
}

export async function vercelPromoteOrRollbackReal(params: {
  vercelToken: string;
  projectId: string;
  deploymentId: string;
  mode: 'promote' | 'rollback';
  teamId?: string;
}) {
  const qs = params.teamId ? `?teamId=${encodeURIComponent(params.teamId)}` : '';
  const endpoint =
    params.mode === 'promote'
      ? `https://api.vercel.com/v10/projects/${encodeURIComponent(params.projectId)}/promote/${encodeURIComponent(params.deploymentId)}${qs}`
      : `https://api.vercel.com/v9/projects/${encodeURIComponent(params.projectId)}/rollback/${encodeURIComponent(params.deploymentId)}${qs}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${params.vercelToken}` },
  });
  const json = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
  if (!res.ok) {
    throw new ProviderHttpError('vercel', res.status, json.error?.message || `Vercel ${params.mode} failed (${res.status})`);
  }
  return { ok: true, mode: params.mode, project_id: params.projectId, deployment_id: params.deploymentId };
}

export async function vercelConfigureDomainReal(params: {
  vercelToken: string;
  projectIdOrName: string;
  domain: string;
  teamId?: string;
}) {
  const qs = params.teamId ? `?teamId=${encodeURIComponent(params.teamId)}` : '';
  const res = await fetch(
    `https://api.vercel.com/v10/projects/${encodeURIComponent(params.projectIdOrName)}/domains${qs}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.vercelToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: params.domain.trim() }),
    },
  );
  const json = (await res.json().catch(() => ({}))) as {
    name?: string;
    verified?: boolean;
    error?: { message?: string };
  };
  if (!res.ok) throw new ProviderHttpError('vercel', res.status, json.error?.message || `Domain configuration failed (${res.status})`);
  return { domain: json.name || params.domain, verified: Boolean(json.verified) };
}

export async function verifyDeploymentUrlLive(rawUrl: string): Promise<{
  reachable: boolean;
  http_status: number | null;
  response_time_ms: number;
  title: string | null;
  final_url: string;
  error?: ReturnType<typeof makeErrorObject>;
}> {
  const check = validatePublicHttpUrl(rawUrl, { requireHttps: false });
  if (!check.ok) {
    return {
      reachable: false,
      http_status: null,
      response_time_ms: 0,
      title: null,
      final_url: rawUrl,
      error: check.error,
    };
  }

  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(check.url.toString(), {
      signal: controller.signal,
      redirect: 'follow',
      headers: { 'User-Agent': 'Cortex-Deployment-Verifier/2.0' },
    });
    const body = await res.text();
    const titleMatch = body.match(/<title[^>]*>([^<]+)<\/title>/i);
    return {
      reachable: res.status >= 200 && res.status < 400,
      http_status: res.status,
      response_time_ms: Date.now() - start,
      title: titleMatch?.[1]?.trim() || null,
      final_url: res.url || check.url.toString(),
    };
  } catch (err) {
    return {
      reachable: false,
      http_status: null,
      response_time_ms: Date.now() - start,
      title: null,
      final_url: rawUrl,
      error: makeErrorObject(
        'DEPLOYMENT_UNREACHABLE',
        err instanceof Error ? err.message : 'Failed to reach deployment URL',
        'deployment',
        { retryable: true },
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}
