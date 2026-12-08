import { Fragment, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { isRestrictedError, type Status } from "@convex-dev/cascade";
import { useCascadeJobs } from "@convex-dev/cascade/react";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";

type InlineRecord = {
  id: string;
  name: string;
  deleted: number;
  nulled: number;
  durationMs: number;
};

type TreeActions = {
  expanded: Record<string, boolean>;
  fileLimits: Record<string, number>;
  toggleExpand: (id: Id<"fsFolders">) => void;
  showMoreFiles: (id: Id<"fsFolders">) => void;
  onAddItems: (folderId: Id<"fsFolders">, count: number) => void;
  onDeleteFolder: (folder: Doc<"fsFolders">) => void;
  onDeleteFile: (file: Doc<"fsFiles">) => void;
  onToggleLock: (fileId: Id<"fsFiles">) => void;
};

function FolderSubtree({
  folder,
  depth,
  actions,
}: {
  folder: Doc<"fsFolders">;
  depth: number;
  actions: TreeActions;
}) {
  const isOpen = Boolean(actions.expanded[folder._id]);
  const fileLimit = actions.fileLimits[folder._id] ?? 10;
  const children = useQuery(
    api.fs.listChildren,
    isOpen ? { folderId: folder._id, fileLimit } : "skip",
  );

  return (
    <Fragment>
      <tr>
        <td>
          <div className="name-cell" style={{ paddingLeft: depth * 18 }}>
            <button
              type="button"
              className="chev"
              aria-label={isOpen ? "Collapse folder" : "Expand folder"}
              onClick={() => actions.toggleExpand(folder._id)}
            >
              {isOpen ? "▾" : "▸"}
            </button>
            <span>📁</span>
            <span
              className="folder-name"
              style={{ fontWeight: depth === 0 ? 600 : 500 }}
              onClick={() => actions.toggleExpand(folder._id)}
            >
              {folder.name}
            </span>
          </div>
        </td>
        <td>
          <div className="row-acts">
            <button
              type="button"
              className="mini"
              onClick={() => actions.onAddItems(folder._id, 100)}
            >
              +100
            </button>
            <button
              type="button"
              className="mini"
              onClick={() => actions.onAddItems(folder._id, 1000)}
            >
              +1k
            </button>
            <button
              type="button"
              className="mini del"
              title="cascade.delete"
              onClick={() => actions.onDeleteFolder(folder)}
            >
              🗑
            </button>
          </div>
        </td>
      </tr>

      {isOpen && children === undefined && (
        <tr className="more-row">
          <td colSpan={2} style={{ paddingLeft: (depth + 1) * 18 + 24 }}>
            Loading…
          </td>
        </tr>
      )}

      {isOpen &&
        children?.subfolders.map((sub) => (
          <FolderSubtree key={sub._id} folder={sub} depth={depth + 1} actions={actions} />
        ))}

      {isOpen &&
        children?.files.map((file) => (
          <tr key={file._id}>
            <td>
              <div className="name-cell" style={{ paddingLeft: (depth + 1) * 18 }}>
                <span className="chev empty">▸</span>
                <span>📄</span>
                <span className={`file-name${file.lockId ? " locked" : ""}`}>{file.name}</span>
                {file.lockId && <span className="pill lock">restrict</span>}
              </div>
            </td>
            <td>
              <div className="row-acts">
                <button
                  type="button"
                  className={`mini lock${file.lockId ? " on" : ""}`}
                  title={file.lockId ? "Remove restrict lock" : "Add restrict lock"}
                  onClick={() => actions.onToggleLock(file._id)}
                >
                  🔒
                </button>
                <button
                  type="button"
                  className="mini del"
                  title="cascade.delete"
                  onClick={() => actions.onDeleteFile(file)}
                >
                  🗑
                </button>
              </div>
            </td>
          </tr>
        ))}

      {isOpen && children?.hasMoreFiles && (
        <tr className="more-row">
          <td colSpan={2} style={{ paddingLeft: (depth + 1) * 18 + 24 }}>
            More files…{" "}
            <button
              type="button"
              className="mini"
              onClick={() => actions.showMoreFiles(folder._id)}
            >
              Show more
            </button>
          </td>
        </tr>
      )}
    </Fragment>
  );
}

function formatDuration(startedAt: number, finishedAt?: number) {
  if (finishedAt === undefined) return "";
  const ms = Math.max(0, finishedAt - startedAt);
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function jobLabel(job: Status) {
  const metaName = (job.metadata as { name?: string } | undefined)?.name;
  if (metaName) return metaName;
  return job.target.kind === "row"
    ? `${job.target.table} · ${job.target.id.slice(0, 8)}`
    : `${job.target.table} (${job.target.index})`;
}

export default function App() {
  const summary = useQuery(api.fs.summary);
  const roots = useQuery(api.fs.listRoots);
  const { jobs, activeCount } = useCascadeJobs(api.fs.listJobs, { limit: 30 });

  const seedTree = useMutation(api.fs.seedTree);
  const deleteFolder = useMutation(api.fs.deleteFolder);
  const deleteFile = useMutation(api.fs.deleteFile);
  const toggleLock = useMutation(api.fs.toggleLock);
  const unlockAndRetry = useMutation(api.fs.unlockAndRetry);
  const cancelJob = useMutation(api.fs.cancelJob);
  const retryJob = useMutation(api.fs.retryJob);
  const cleanupJobs = useMutation(api.fs.cleanupJobs);

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [fileLimits, setFileLimits] = useState<Record<string, number>>({});
  const [toast, setToast] = useState<string | null>(null);
  const [inlineDone, setInlineDone] = useState<InlineRecord[]>([]);

  const handleSeedRoot = async (prefix: string, count: number, withDeepLock = false) => {
    setToast(null);
    const id = await seedTree({
      name: `${prefix}-${Date.now().toString(36).slice(-4)}`,
      count,
      withDeepLock,
    });
    setExpanded((prev) => ({ ...prev, [id]: true }));
  };

  const handleAddItems = async (folderId: Id<"fsFolders">, count: number) => {
    setToast(null);
    await seedTree({ parentId: folderId, count });
    setExpanded((prev) => ({ ...prev, [folderId]: true }));
  };

  const handleDeleteFolder = async (folder: Doc<"fsFolders">) => {
    setToast(null);
    const t0 = Date.now();
    try {
      const res = await deleteFolder({ id: folder._id });
      if (res.status === "done") {
        setInlineDone((prev) => [
          {
            id: `inline-${Date.now()}-${Math.random()}`,
            name: `${folder.name} (inline)`,
            deleted: res.deleted,
            nulled: res.nulled,
            durationMs: Math.max(1, Date.now() - t0),
          },
          ...prev.slice(0, 14),
        ]);
      }
    } catch (err) {
      if (isRestrictedError(err)) {
        setToast(
          `Restricted: "${folder.name}" blocked by ${err.data.table}.${err.data.field} (rolled back)`,
        );
      } else {
        setToast(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleDeleteFile = async (file: Doc<"fsFiles">) => {
    setToast(null);
    const t0 = Date.now();
    try {
      const res = await deleteFile({ id: file._id });
      if (res.status === "done") {
        setInlineDone((prev) => [
          {
            id: `inline-${Date.now()}-${Math.random()}`,
            name: `${file.name} (inline)`,
            deleted: res.deleted,
            nulled: res.nulled,
            durationMs: Math.max(1, Date.now() - t0),
          },
          ...prev.slice(0, 14),
        ]);
      }
    } catch (err) {
      if (isRestrictedError(err)) {
        setToast(`Restricted: "${file.name}" has an active lock (unlock it first)`);
      } else {
        setToast(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const treeActions: TreeActions = {
    expanded,
    fileLimits,
    toggleExpand: (id) => setExpanded((prev) => ({ ...prev, [id]: !prev[id] })),
    showMoreFiles: (id) =>
      setFileLimits((prev) => ({ ...prev, [id]: (prev[id] ?? 10) + 25 })),
    onAddItems: (folderId, count) => {
      void handleAddItems(folderId, count);
    },
    onDeleteFolder: (folder) => {
      void handleDeleteFolder(folder);
    },
    onDeleteFile: (file) => {
      void handleDeleteFile(file);
    },
    onToggleLock: (fileId) => {
      void toggleLock({ fileId });
    },
  };

  const totalDocs = (summary?.folders ?? 0) + (summary?.files ?? 0) + (summary?.locks ?? 0);

  return (
    <div className="shell">
      <div className="panel">
        <div className="bar">
          <div className="bar-title">
            <span>File System</span>
            <span className="count-pill">{totalDocs.toLocaleString()} docs</span>
          </div>
          <div className="actions">
            <button type="button" onClick={() => void handleSeedRoot("project", 100)}>
              +100
            </button>
            <button type="button" onClick={() => void handleSeedRoot("archive", 1000)}>
              +1,000
            </button>
            <button type="button" onClick={() => void handleSeedRoot("dataset", 5000)}>
              +5,000
            </button>
            <button type="button" onClick={() => void handleSeedRoot("legal-hold", 500, true)}>
              +Locked Tree
            </button>
          </div>
        </div>

        {toast && (
          <div className="toast">
            <span>{toast}</span>
            <button type="button" className="mini" onClick={() => setToast(null)}>
              ✕
            </button>
          </div>
        )}

        <div className="tree-wrap">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th style={{ width: 170, textAlign: "right" }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {roots === undefined ? (
                <tr>
                  <td colSpan={2} className="empty-cell">
                    Loading…
                  </td>
                </tr>
              ) : roots.length === 0 ? (
                <tr>
                  <td colSpan={2} className="empty-cell">
                    Empty — add a folder above
                  </td>
                </tr>
              ) : (
                roots.map((folder) => (
                  <FolderSubtree key={folder._id} folder={folder} depth={0} actions={treeActions} />
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="footer">
          <div className="foot-group">
            <span>
              <b>{(summary?.folders ?? 0).toLocaleString()}</b> folders
            </span>
            <span>
              <b>{(summary?.files ?? 0).toLocaleString()}</b> files
            </span>
            <span>
              <b>{(summary?.locks ?? 0).toLocaleString()}</b> locks
            </span>
          </div>
          <span style={{ color: "var(--dim)" }}>Triggers rowCounts</span>
        </div>
      </div>

      <div className="panel">
        <div className="bar">
          <div className="bar-title">
            <span>Deletion Queue</span>
            <span className="count-pill">{activeCount} active</span>
          </div>
          <div className="actions">
            <button
              type="button"
              className="mini"
              onClick={() => {
                setInlineDone([]);
                void cleanupJobs({});
              }}
            >
              Clear done
            </button>
          </div>
        </div>

        <div className="queue">
          {jobs?.map((job) => {
            const dur = formatDuration(job.startedAt, job.finishedAt);
            return (
              <div className="job" key={job.jobId}>
                <div className="job-top">
                  <div className="job-name">
                    <span className={`pill ${job.state}`}>
                      {job.state === "running" && <span className="pulse" />}
                      {job.state}
                    </span>
                    <span className="job-title">{jobLabel(job)}</span>
                  </div>
                  <div className="actions">
                    <span className="num">{job.deleted.toLocaleString()} deleted</span>
                    {job.state === "running" && (
                      <button
                        type="button"
                        className="mini"
                        title="Cancel"
                        onClick={() => void cancelJob({ jobId: job.jobId })}
                      >
                        ■
                      </button>
                    )}
                  </div>
                </div>

                <div className="bar-track">
                  <div className={`bar-fill ${job.state}`} />
                </div>

                <div className="chips">
                  {Object.entries(job.byTable).map(([table, count]) => (
                    <span className="chip" key={table}>
                      {table}: {count.toLocaleString()}
                    </span>
                  ))}
                  <span className="chip">
                    {job.steps} {job.steps === 1 ? "step" : "steps"}
                    {dur ? ` · ${dur}` : ""}
                  </span>
                </div>

                {job.state === "blocked" && job.blockedBy && (
                  <div className="blocker">
                    <span>
                      Blocked by <b>{job.blockedBy.table}.{job.blockedBy.field}</b>
                    </span>
                    {job.blockedBy.table === "fsLocks" ? (
                      <button
                        type="button"
                        onClick={() =>
                          void unlockAndRetry({
                            jobId: job.jobId,
                            lockId: job.blockedBy!.id as Id<"fsLocks">,
                          })
                        }
                      >
                        Unlock &amp; Retry
                      </button>
                    ) : (
                      <button type="button" onClick={() => void retryJob({ jobId: job.jobId })}>
                        Retry
                      </button>
                    )}
                  </div>
                )}

                {job.state === "failed" && (
                  <div className="err-box">
                    <span>{job.error ?? "Step failed"}</span>
                    <button type="button" onClick={() => void retryJob({ jobId: job.jobId })}>
                      Retry
                    </button>
                  </div>
                )}
              </div>
            );
          })}

          {inlineDone.map((item) => (
            <div className="job" key={item.id}>
              <div className="job-top">
                <div className="job-name">
                  <span className="pill done">done</span>
                  <span className="job-title">{item.name}</span>
                </div>
                <span className="num">{item.deleted.toLocaleString()} deleted</span>
              </div>
              <div className="bar-track">
                <div className="bar-fill done" />
              </div>
              <div className="chips">
                <span className="chip">1 step · {item.durationMs}ms</span>
              </div>
            </div>
          ))}

          {(!jobs || jobs.length === 0) && inlineDone.length === 0 && (
            <div className="empty-cell">Delete a folder to watch the queue</div>
          )}
        </div>
      </div>
    </div>
  );
}
