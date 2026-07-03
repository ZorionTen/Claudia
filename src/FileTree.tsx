import { useState, useEffect, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";

interface FsEntry {
  name: string;
  path: string;
  is_dir: boolean;
  branch?: string | null;
}

interface GitInfo {
  is_repo: boolean;
  branch: string | null;
  root: string | null;
  dirty: Record<string, string>;
}

interface FileTreeProps {
  directory: string;
  selected: string[];
  onToggleSelect: (path: string) => void;
  onCollapse?: () => void;
}

function FolderIcon({ open }: { open: boolean }) {
  return (
    <svg className="ftree-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      {open ? (
        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v1H6l-3 7z" />
      ) : (
        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      )}
    </svg>
  );
}

function FileIcon() {
  return (
    <svg className="ftree-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
    </svg>
  );
}

function gitClass(code: string): string {
  if (code.includes("?")) return "untracked";
  if (code.includes("A")) return "added";
  if (code.includes("D")) return "deleted";
  if (code.includes("R")) return "renamed";
  if (code.includes("M")) return "modified";
  return "other";
}

function gitBadge(code: string): string {
  if (code.includes("?")) return "U";
  if (code.includes("A")) return "A";
  if (code.includes("D")) return "D";
  if (code.includes("R")) return "R";
  if (code.includes("M")) return "M";
  return "•";
}

export default function FileTree({ directory, selected, onToggleSelect, onCollapse }: FileTreeProps) {
  const [rootEntries, setRootEntries] = useState<FsEntry[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [children, setChildren] = useState<Record<string, FsEntry[]>>({});
  const [git, setGit] = useState<GitInfo | null>(null);
  const [error, setError] = useState("");

  const selectedSet = new Set(selected);

  const load = useCallback(async () => {
    try {
      const entries = await invoke<FsEntry[]>("list_dir", { path: directory });
      setRootEntries(entries);
      setError("");
    } catch (e) {
      setRootEntries([]);
      setError(String(e));
    }
    try {
      setGit(await invoke<GitInfo>("git_info", { directory }));
    } catch {
      setGit(null);
    }
  }, [directory]);

  useEffect(() => {
    setExpanded(new Set());
    setChildren({});
    load();
  }, [load]);

  const toggleFolder = useCallback(
    async (path: string) => {
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        return next;
      });
      setChildren((prev) => {
        if (prev[path]) return prev;
        invoke<FsEntry[]>("list_dir", { path })
          .then((entries) => setChildren((c) => ({ ...c, [path]: entries })))
          .catch(() => setChildren((c) => ({ ...c, [path]: [] })));
        return prev;
      });
    },
    []
  );

  const renderEntries = (entries: FsEntry[], depth: number): React.ReactNode => (
    <>
      {entries.map((e) => {
        const status = git?.dirty[e.path];
        if (e.is_dir) {
          const isOpen = expanded.has(e.path);
          return (
            <div key={e.path}>
              <div
                className="ftree-row ftree-folder"
                style={{ paddingLeft: 8 + depth * 12 }}
                onClick={() => toggleFolder(e.path)}
                title={e.name}
              >
                <span className="ftree-caret">{isOpen ? "▾" : "▸"}</span>
                <FolderIcon open={isOpen} />
                <span className="ftree-name">{e.name}</span>
                {e.branch && (
                  <span className="ftree-branch" title={`git branch: ${e.branch}`}>
                    ⎇ {e.branch}
                  </span>
                )}
              </div>
              {isOpen && children[e.path] && renderEntries(children[e.path], depth + 1)}
            </div>
          );
        }
        const sel = selectedSet.has(e.path);
        return (
          <div
            key={e.path}
            className={`ftree-row ftree-file ${sel ? "selected" : ""}`}
            style={{ paddingLeft: 8 + depth * 12 + 14 }}
            onClick={() => onToggleSelect(e.path)}
            title={e.path}
          >
            <FileIcon />
            <span className="ftree-name">{e.name}</span>
            {status && (
              <span className={`ftree-git git-${gitClass(status)}`} title={`git: ${status}`}>
                {gitBadge(status)}
              </span>
            )}
            {sel && <span className="ftree-check">✓</span>}
          </div>
        );
      })}
    </>
  );

  return (
    <div className="filetree-panel">
      <div className="filetree-header">
        <span className="filetree-title">Files</span>
        <div className="filetree-header-btns">
          <button className="filetree-refresh" title="Refresh tree & git status" onClick={load}>
            ⟳
          </button>
          {onCollapse && (
            <button className="filetree-refresh" title="Collapse" onClick={onCollapse}>
              «
            </button>
          )}
        </div>
      </div>
      {git?.is_repo && (
        <div className="filetree-git-bar" title={git.root || ""}>
          <span className="git-branch-ico">⎇</span>
          <span className="git-branch">{git.branch || "—"}</span>
          {git.root && <span className="git-repo">{git.root.split("/").filter(Boolean).pop()}</span>}
        </div>
      )}
      <div className="filetree-body">
        {error ? (
          <div className="filetree-error">{error}</div>
        ) : rootEntries.length === 0 ? (
          <div className="filetree-empty">Empty directory.</div>
        ) : (
          renderEntries(rootEntries, 0)
        )}
      </div>
    </div>
  );
}
