import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  Check,
  CheckCircle2,
  Code2,
  Eye,
  FileCode,
  FilePlus,
  History,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import type { SessionState } from '../../shared/types.ts';

interface FilesViewProps {
  session: SessionState;
  onSaveFile: (path: string, content: string) => Promise<void>;
  onDeleteFile: (path: string) => Promise<void>;
  onCreateCheckpoint: (name: string, description?: string) => Promise<void>;
  onRestoreCheckpoint: (cpId: string) => Promise<void>;
}

interface BundleDiagnostic {
  path: string;
  ok: boolean;
  error?: string;
}

export const FilesView: React.FC<FilesViewProps> = ({
  session,
  onSaveFile,
  onDeleteFile,
  onCreateCheckpoint,
  onRestoreCheckpoint,
}) => {
  const filePaths = useMemo(() => Object.keys(session.files).sort(), [session.files]);
  const checkpoints = session.checkpoints ?? [];
  const [selectedPath, setSelectedPath] = useState<string>(filePaths[0] ?? '');
  const [draft, setDraft] = useState<string>('');
  const [subMode, setSubMode] = useState<'code' | 'preview'>('code');
  const [creating, setCreating] = useState(false);
  const [newPath, setNewPath] = useState('');
  const [previewHtml, setPreviewHtml] = useState('');
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [checkpointsOpen, setCheckpointsOpen] = useState(false);
  const [checkpointName, setCheckpointName] = useState('');
  const [checkingBundle, setCheckingBundle] = useState(false);
  const [bundleReport, setBundleReport] = useState<{
    checked: number;
    allValid: boolean;
    diagnostics: BundleDiagnostic[];
  } | null>(null);
  const uploadRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!selectedPath || !session.files[selectedPath]) {
      const next = filePaths[0] ?? '';
      setSelectedPath(next);
      setDraft(next ? session.files[next].content : '');
    } else {
      setDraft(session.files[selectedPath].content);
    }
  }, [filePaths, selectedPath, session.files]);

  const refreshPreview = async () => {
    setLoadingPreview(true);
    try {
      const res = await fetch(`/api/sessions/${session.id}/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: session.files }),
      });
      const data = (await res.json()) as { html?: string };
      setPreviewHtml(data.html ?? '');
    } finally {
      setLoadingPreview(false);
    }
  };

  useEffect(() => {
    if (subMode === 'preview') {
      void refreshPreview();
    }
  }, [subMode, session.files]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newPath.trim().replace(/^\/+/, '');
    if (!clean) return;
    await onSaveFile(clean, '');
    setSelectedPath(clean);
    setNewPath('');
    setCreating(false);
  };

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList) return;
    for (const file of Array.from(fileList)) {
      const text = await file.text();
      await onSaveFile(file.name, text);
      setSelectedPath(file.name);
    }
    e.target.value = '';
  };

  const handleRunBundleCheck = async () => {
    setCheckingBundle(true);
    try {
      const res = await fetch(`/api/sessions/${session.id}/bundle-check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snapshot: session }),
      });
      const data = (await res.json()) as {
        checked: number;
        allValid: boolean;
        diagnostics: BundleDiagnostic[];
      };
      setBundleReport(data);
    } finally {
      setCheckingBundle(false);
    }
  };

  const handleSnapshot = async (e: React.FormEvent) => {
    e.preventDefault();
    const label = checkpointName.trim() || `Snapshot ${checkpoints.length + 1}`;
    await onCreateCheckpoint(label);
    setCheckpointName('');
  };

  const activeFile = session.files[selectedPath];
  const isDirty = activeFile !== undefined && draft !== activeFile.content;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 sm:px-6 sm:py-4 dark:border-slate-800">
        <div>
          <h1 className="font-display text-base sm:text-lg font-semibold text-slate-900 dark:text-slate-100">
            Workspace Files ({filePaths.length})
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Files uploaded by you or edited via Cortex tools · {checkpoints.length} checkpoints saved
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={uploadRef}
            type="file"
            multiple
            onChange={(e) => void handleUpload(e)}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => uploadRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
          >
            <Upload className="h-3.5 w-3.5" />
            <span>Upload</span>
          </button>
          <button
            type="button"
            onClick={() => setCreating((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
          >
            <FilePlus className="h-3.5 w-3.5" />
            <span>New File</span>
          </button>
          <button
            type="button"
            onClick={() => void handleRunBundleCheck()}
            disabled={checkingBundle || filePaths.length === 0}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
          >
            <ShieldCheck className="h-3.5 w-3.5 text-[#7C68EE]" />
            <span>{checkingBundle ? 'Checking...' : 'Syntax Check'}</span>
          </button>
          <button
            type="button"
            onClick={() => setCheckpointsOpen((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium cursor-pointer ${
              checkpointsOpen
                ? 'border-[#8B7BF7] bg-[#F3F0FF] text-[#5B47E0] dark:border-[#7C68EE] dark:bg-[#191630] dark:text-[#C4B5FD]'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200'
            }`}
          >
            <History className="h-3.5 w-3.5" />
            <span>Checkpoints ({checkpoints.length})</span>
          </button>

          <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-900">
            <button
              type="button"
              onClick={() => setSubMode('code')}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
                subMode === 'code'
                  ? 'bg-white text-slate-900 shadow-2xs dark:bg-slate-800 dark:text-white'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              <Code2 className="h-3.5 w-3.5" />
              <span>Code</span>
            </button>
            <button
              type="button"
              onClick={() => setSubMode('preview')}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
                subMode === 'preview'
                  ? 'bg-white text-slate-900 shadow-2xs dark:bg-slate-800 dark:text-white'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              <Eye className="h-3.5 w-3.5" />
              <span>Preview</span>
            </button>
          </div>
        </div>
      </div>

      {bundleReport && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2.5 sm:px-6 text-xs dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-wrap items-center gap-3">
            {bundleReport.allValid ? (
              <span className="inline-flex items-center gap-1.5 font-medium text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="h-3.5 w-3.5" />
                Checked {bundleReport.checked} code file(s) — no syntax errors
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 font-medium text-rose-600 dark:text-rose-400">
                <XCircle className="h-3.5 w-3.5" />
                {bundleReport.diagnostics.filter((d) => !d.ok).length} file(s) reported diagnostics
              </span>
            )}
            {bundleReport.diagnostics
              .filter((d) => !d.ok)
              .map((d) => (
                <span key={d.path} className="font-mono text-[11px] text-rose-600 dark:text-rose-300">
                  {d.path}: {d.error}
                </span>
              ))}
          </div>
          <button
            type="button"
            onClick={() => setBundleReport(null)}
            className="text-slate-400 hover:text-slate-600 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {checkpointsOpen && (
        <div className="border-b border-slate-200 bg-[#FAFAFC] px-4 py-3.5 sm:px-6 dark:border-slate-800 dark:bg-[#0F1420]">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <form onSubmit={handleSnapshot} className="flex w-full sm:w-auto flex-wrap items-center gap-2">
              <input
                type="text"
                value={checkpointName}
                onChange={(e) => setCheckpointName(e.target.value)}
                placeholder="Checkpoint label (e.g. before refactor)"
                className="min-w-0 flex-1 sm:w-64 sm:flex-none rounded-lg border border-slate-200 bg-white px-3 py-2 sm:py-1.5 text-base sm:text-xs text-slate-900 focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
              <button
                type="submit"
                className="inline-flex min-h-[40px] sm:min-h-0 items-center gap-1.5 rounded-lg bg-[#111827] px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 cursor-pointer dark:bg-[#7C68EE]"
              >
                <Camera className="h-3.5 w-3.5" />
                <span>Save Snapshot</span>
              </button>
            </form>
            <button
              type="button"
              onClick={() => setCheckpointsOpen(false)}
              className="text-xs text-slate-400 hover:text-slate-600 cursor-pointer"
            >
              Close
            </button>
          </div>
          {checkpoints.length > 0 ? (
            <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {checkpoints.map((cp) => (
                <div
                  key={cp.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-800 dark:bg-[#111827]"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium text-slate-900 dark:text-slate-100">
                      {cp.name}
                    </div>
                    <div className="font-mono text-[10px] text-slate-400 tabular-nums">
                      {cp.fileCount} files · {new Date(cp.createdAt).toLocaleTimeString()}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void onRestoreCheckpoint(cp.id)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:border-[#8B7BF7] hover:text-[#5B47E0] cursor-pointer dark:border-slate-700 dark:text-slate-200"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span>Restore</span>
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <p className="mt-2.5 text-xs text-slate-500">
              No checkpoints saved yet. Save a snapshot here or ask Cortex to call <code className="font-mono">checkpoint_create</code>.
            </p>
          )}
        </div>
      )}

      {creating && (
        <form
          onSubmit={handleCreate}
          className="flex items-center gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2.5 sm:px-6 dark:border-slate-800 dark:bg-slate-900"
        >
          <input
            type="text"
            value={newPath}
            onChange={(e) => setNewPath(e.target.value)}
            placeholder="e.g. src/index.html or notes.md"
            className="min-w-0 max-w-sm flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 sm:py-1.5 font-mono text-base sm:text-xs focus:border-[#8B7BF7] focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
          />
          <button
            type="submit"
            className="min-h-[40px] sm:min-h-0 rounded-lg bg-[#111827] px-3 py-1.5 text-xs font-medium text-white cursor-pointer dark:bg-[#7C68EE]"
          >
            Create
          </button>
          <button
            type="button"
            onClick={() => setCreating(false)}
            className="flex h-10 w-10 sm:h-auto sm:w-auto items-center justify-center p-1 text-slate-400 hover:text-slate-600 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </form>
      )}

      {filePaths.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
          <FileCode className="h-9 w-9 text-slate-300 dark:text-slate-700" />
          <p className="mt-3 text-sm font-medium text-slate-700 dark:text-slate-300">
            This workspace is empty
          </p>
          <p className="mt-1 max-w-sm text-xs text-slate-500 dark:text-slate-400">
            Upload files from your computer, create a new file, or ask Cortex in chat to write code or documents here.
          </p>
        </div>
      ) : subMode === 'preview' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-2 sm:px-6 text-xs dark:border-slate-800">
            <span className="truncate text-slate-500 dark:text-slate-400">
              Compiled with esbuild from sandbox workspace
            </span>
            <button
              type="button"
              onClick={() => void refreshPreview()}
              className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-slate-700 dark:text-slate-300"
            >
              <RefreshCw className={`h-3 w-3 ${loadingPreview ? 'animate-spin' : ''}`} />
              <span>Reload</span>
            </button>
          </div>
          <iframe
            title="Workspace Preview"
            sandbox="allow-scripts"
            srcDoc={previewHtml}
            className="min-h-0 flex-1 w-full bg-white"
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col md:grid md:grid-cols-[240px_minmax(0,1fr)]">
          <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto no-scrollbar border-b border-slate-200 p-2.5 md:block md:overflow-y-auto md:border-b-0 md:border-r md:p-3 md:space-y-1 dark:border-slate-800">
            {filePaths.map((p) => {
              const selected = p === selectedPath;
              return (
                <div
                  key={p}
                  className={`flex shrink-0 items-center justify-between rounded-lg px-2.5 py-2 md:py-1.5 text-xs font-mono ${
                    selected
                      ? 'bg-[#F3F0FF] font-medium text-[#5B47E0] dark:bg-slate-800 dark:text-white'
                      : 'text-slate-600 hover:bg-slate-50 dark:text-slate-400 dark:hover:bg-slate-800/40'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedPath(p)}
                    className="flex min-w-0 flex-1 items-center gap-2 truncate text-left cursor-pointer"
                  >
                    <FileCode className="h-3.5 w-3.5 shrink-0" />
                    <span className="max-w-[160px] md:max-w-none truncate">{p}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void onDeleteFile(p)}
                    className="ml-2 text-slate-400 hover:text-rose-600 cursor-pointer"
                    aria-label={`Delete ${p}`}
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </div>

          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex items-center justify-between border-b border-slate-200 px-4 py-2 text-xs dark:border-slate-800">
              <span className="truncate font-mono text-slate-600 dark:text-slate-400">{selectedPath}</span>
              {isDirty && (
                <button
                  type="button"
                  onClick={() => void onSaveFile(selectedPath, draft)}
                  className="inline-flex min-h-[34px] sm:min-h-0 shrink-0 items-center gap-1 rounded-md bg-[#111827] px-3 py-1 text-xs font-medium text-white cursor-pointer dark:bg-[#7C68EE]"
                >
                  <Check className="h-3 w-3" />
                  <span>Save</span>
                </button>
              )}
            </div>
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              spellCheck={false}
              className="min-h-[220px] flex-1 resize-none bg-slate-950 p-3.5 sm:p-4 font-mono text-sm sm:text-xs leading-relaxed text-slate-100 focus:outline-none"
            />
          </div>
        </div>
      )}
    </div>
  );
};
