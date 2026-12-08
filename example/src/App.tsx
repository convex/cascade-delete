import { Fragment, useEffect, useMemo, useState } from "react";
import { useMutation, usePaginatedQuery, useQuery } from "convex/react";
import { isRestrictedError, type Status } from "@convex-dev/cascade-delete";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";

type InlineRecord = {
  id: string;
  name: string;
  deleted: number;
  nulled: number;
  durationMs: number;
};

type OptimisticJob = {
  tempId: string;
  name: string;
  jobId?: string;
  deleted: number;
};

type TreeActions = {
  expanded: Record<string, boolean>;
  pendingLocks: Record<string, boolean>;
  deletingIds: ReadonlySet<string>;
  toggleExpand: (id: Id<"fsFolders">) => void;
  onAddItems: (folderId: Id<"fsFolders">, count: number) => void;
  onDeleteFolder: (folder: Doc<"fsFolders">) => void;
  onDeleteFile: (file: Doc<"fsFiles">) => void;
  onSetLock: (fileId: Id<"fsFiles">, locked: boolean) => void;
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
  const subfolders = usePaginatedQuery(
    api.fs.listSubfolders,
    isOpen ? { folderId: folder._id } : "skip",
    { initialNumItems: 25 },
  );
  const files = usePaginatedQuery(
    api.fs.listFiles,
    isOpen ? { folderId: folder._id } : "skip",
    { initialNumItems: 12 },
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

      {isOpen &&
        subfolders.status === "LoadingFirstPage" &&
        files.status === "LoadingFirstPage" && (
          <tr className="more-row">
            <td colSpan={2} style={{ paddingLeft: (depth + 1) * 18 + 24 }}>
              Loading…
            </td>
          </tr>
        )}

      {isOpen &&
        subfolders.results
          .filter((sub) => !actions.deletingIds.has(sub._id))
          .map((sub) => (
            <FolderSubtree key={sub._id} folder={sub} depth={depth + 1} actions={actions} />
          ))}

      {isOpen && subfolders.status === "CanLoadMore" && (
        <tr className="more-row">
          <td colSpan={2} style={{ paddingLeft: (depth + 1) * 18 + 24 }}>
            <button type="button" className="mini" onClick={() => subfolders.loadMore(25)}>
              Show more subfolders
            </button>
          </td>
        </tr>
      )}

      {isOpen &&
        files.results
          .filter((file) => !actions.deletingIds.has(file._id))
          .map((file) => {
          const locked = Boolean(file.lockId);
          const busy = Boolean(actions.pendingLocks[file._id]);
          return (
            <tr key={file._id}>
              <td>
                <div className="name-cell" style={{ paddingLeft: (depth + 1) * 18 }}>
                  <span className="chev empty">▸</span>
                  <span>📄</span>
                  <span className={`file-name${locked ? " locked" : ""}`}>{file.name}</span>
                  {locked && <span className="pill lock">restrict</span>}
                </div>
              </td>
              <td>
                <div className="row-acts">
                  <button
                    type="button"
                    className={`mini lock${locked ? " on" : ""}`}
                    disabled={busy}
                    title={locked ? "Remove restrict lock" : "Add restrict lock"}
                    onClick={() => actions.onSetLock(file._id, !locked)}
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
          );
        })}

      {isOpen && files.status === "CanLoadMore" && (
        <tr className="more-row">
          <td colSpan={2} style={{ paddingLeft: (depth + 1) * 18 + 24 }}>
            <button type="button" className="mini" onClick={() => files.loadMore(25)}>
              Show more files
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
  const roots = usePaginatedQuery(api.fs.listRoots, {}, { initialNumItems: 25 });
  const runningJobs = usePaginatedQuery(
    api.fs.listJobsByState,
    { state: "running" },
    { initialNumItems: 50 },
  );
  const blockedJobs = usePaginatedQuery(
    api.fs.listJobsByState,
    { state: "blocked" },
    { initialNumItems: 50 },
  );
  const failedJobs = usePaginatedQuery(
    api.fs.listJobsByState,
    { state: "failed" },
    { initialNumItems: 50 },
  );
  const finishedJobs = useQuery(api.fs.listFinishedJobs, { limit: 30 });

  const seedTree = useMutation(api.fs.seedTree);
  const deleteFolder = useMutation(api.fs.deleteFolder);
  const deleteFile = useMutation(api.fs.deleteFile);
  const setLock = useMutation(api.fs.setLock);
  const unlockAndRetry = useMutation(api.fs.unlockAndRetry);
  const retryJob = useMutation(api.fs.retryJob);

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [pendingLocks, setPendingLocks] = useState<Record<string, boolean>>({});
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [optimisticJobs, setOptimisticJobs] = useState<OptimisticJob[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  const [inlineDone, setInlineDone] = useState<InlineRecord[]>([]);
  // Exact finished job IDs dismissed via "Clear done" — immune to browser clock skew
  // so future completions are never hidden.
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());

  const activeJobs = useMemo(
    () => [...runningJobs.results, ...blockedJobs.results, ...failedJobs.results],
    [runningJobs.results, blockedJobs.results, failedJobs.results],
  );

  // Drop any optimistic placeholder once the real server job has arrived in any queue bucket.
  const serverJobIds = useMemo(() => {
    const ids = new Set<string>();
    for (const j of activeJobs) ids.add(j.jobId);
    for (const j of finishedJobs ?? []) ids.add(j.jobId);
    return ids;
  }, [activeJobs, finishedJobs]);

  const pendingOptimisticJobs = useMemo(
    () => optimisticJobs.filter((o) => !o.jobId || !serverJobIds.has(o.jobId)),
    [optimisticJobs, serverJobIds],
  );

  useEffect(() => {
    setOptimisticJobs((prev) => {
      const next = prev.filter((o) => !o.jobId || !serverJobIds.has(o.jobId));
      return next.length === prev.length ? prev : next;
    });
  }, [serverJobIds]);

  const activeCount = activeJobs.length + pendingOptimisticJobs.length;
  const hasMoreActive =
    runningJobs.status === "CanLoadMore" ||
    blockedJobs.status === "CanLoadMore" ||
    failedJobs.status === "CanLoadMore";

  const visibleFinished = useMemo(
    () => (finishedJobs ?? []).filter((job) => !dismissedIds.has(job.jobId)),
    [finishedJobs, dismissedIds],
  );
  const visibleJobs = useMemo(
    () => [...activeJobs, ...visibleFinished],
    [activeJobs, visibleFinished],
  );
  const visibleRoots = useMemo(
    () => roots.results.filter((folder) => !deletingIds.has(folder._id)),
    [roots.results, deletingIds],
  );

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
    try {
      await seedTree({ parentId: folderId, count });
      setExpanded((prev) => ({ ...prev, [folderId]: true }));
    } catch (err) {
      setToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSetLock = async (fileId: Id<"fsFiles">, locked: boolean) => {
    setPendingLocks((prev) => ({ ...prev, [fileId]: true }));
    try {
      await setLock({ fileId, locked });
    } catch (err) {
      setToast(err instanceof Error ? err.message : String(err));
    } finally {
      setPendingLocks((prev) => {
        const next = { ...prev };
        delete next[fileId];
        return next;
      });
    }
  };

  const handleDeleteFolder = async (folder: Doc<"fsFolders">) => {
    setToast(null);
    const t0 = Date.now();
    const tempId = `opt-${Date.now()}-${Math.random()}`;
    // Optimistically remove from the tree and show in the queue immediately (0ms).
    setDeletingIds((prev) => new Set(prev).add(folder._id));
    setOptimisticJobs((prev) => [{ tempId, name: folder.name, deleted: 0 }, ...prev]);

    try {
      const res = await deleteFolder({ id: folder._id });
      if (res.status === "running" && res.jobId) {
        // Keep the optimistic card pinned with its real jobId until the live query catches up.
        setOptimisticJobs((prev) =>
          prev.map((o) =>
            o.tempId === tempId ? { ...o, jobId: res.jobId, deleted: res.deleted } : o,
          ),
        );
      } else {
        setOptimisticJobs((prev) => prev.filter((o) => o.tempId !== tempId));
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
      }
    } catch (err) {
      // Roll back optimistic removal & queue card on restrict or failure.
      setOptimisticJobs((prev) => prev.filter((o) => o.tempId !== tempId));
      setDeletingIds((prev) => {
        const next = new Set(prev);
        next.delete(folder._id);
        return next;
      });
      if (isRestrictedError(err)) {
        setToast(
          `Restricted: "${folder.name}" blocked by ${err.data.table}.${err.data.field} (rolled back)`,
        );
      } else {
        setToast(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    setDeletingIds((prev) => {
      const next = new Set(prev);
      next.delete(folder._id);
      return next;
    });
  };

  const handleDeleteFile = async (file: Doc<"fsFiles">) => {
    setToast(null);
    const t0 = Date.now();
    const tempId = `opt-${Date.now()}-${Math.random()}`;
    setDeletingIds((prev) => new Set(prev).add(file._id));
    setOptimisticJobs((prev) => [{ tempId, name: file.name, deleted: 0 }, ...prev]);

    try {
      const res = await deleteFile({ id: file._id });
      setOptimisticJobs((prev) => prev.filter((o) => o.tempId !== tempId));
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
      setOptimisticJobs((prev) => prev.filter((o) => o.tempId !== tempId));
      if (isRestrictedError(err)) {
        setToast(`Restricted: "${file.name}" has an active lock (unlock it first)`);
      } else {
        setToast(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setDeletingIds((prev) => {
        const next = new Set(prev);
        next.delete(file._id);
        return next;
      });
    }
  };

  const treeActions: TreeActions = {
    expanded,
    pendingLocks,
    deletingIds,
    toggleExpand: (id) => setExpanded((prev) => ({ ...prev, [id]: !prev[id] })),
    onAddItems: (folderId, count) => {
      void handleAddItems(folderId, count);
    },
    onDeleteFolder: (folder) => {
      void handleDeleteFolder(folder);
    },
    onDeleteFile: (file) => {
      void handleDeleteFile(file);
    },
    onSetLock: (fileId, locked) => {
      void handleSetLock(fileId, locked);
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
              {roots.status === "LoadingFirstPage" ? (
                <tr>
                  <td colSpan={2} className="empty-cell">
                    Loading…
                  </td>
                </tr>
              ) : visibleRoots.length === 0 ? (
                <tr>
                  <td colSpan={2} className="empty-cell">
                    Empty — add a folder above
                  </td>
                </tr>
              ) : (
                <>
                  {visibleRoots.map((folder) => (
                    <FolderSubtree
                      key={folder._id}
                      folder={folder}
                      depth={0}
                      actions={treeActions}
                    />
                  ))}
                  {roots.status === "CanLoadMore" && (
                    <tr className="more-row">
                      <td colSpan={2} style={{ textAlign: "center" }}>
                        <button type="button" className="mini" onClick={() => roots.loadMore(25)}>
                          Show more folders
                        </button>
                      </td>
                    </tr>
                  )}
                </>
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
            <span className="count-pill">
              {activeCount}
              {hasMoreActive ? "+" : ""} active
            </span>
          </div>
          <div className="actions">
            <button
              type="button"
              className="mini"
              onClick={() => {
                setInlineDone([]);
                setDismissedIds((prev) => {
                  const next = new Set(prev);
                  for (const j of finishedJobs ?? []) {
                    next.add(j.jobId);
                  }
                  return next;
                });
              }}
            >
              Clear done
            </button>
          </div>
        </div>

        <div className="queue">
          {pendingOptimisticJobs.map((item) => (
            <div className="job" key={item.tempId}>
              <div className="job-top">
                <div className="job-name">
                  <span className="pill running">
                    <span className="pulse" />
                    running
                  </span>
                  <span className="job-title">{item.name}</span>
                </div>
                <span className="num">
                  {item.deleted > 0 ? `${item.deleted.toLocaleString()} deleted` : "starting…"}
                </span>
              </div>
              <div className="bar-track">
                <div className="bar-fill running" />
              </div>
            </div>
          ))}

          {visibleJobs?.map((job) => {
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
                  <span className="num">{job.deleted.toLocaleString()} deleted</span>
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
                            expectedLockId: job.blockedBy!.id as Id<"fsLocks">,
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

          {hasMoreActive && (
            <div className="empty-cell" style={{ padding: 12 }}>
              <button
                type="button"
                className="mini"
                onClick={() => {
                  if (runningJobs.status === "CanLoadMore") runningJobs.loadMore(50);
                  if (blockedJobs.status === "CanLoadMore") blockedJobs.loadMore(50);
                  if (failedJobs.status === "CanLoadMore") failedJobs.loadMore(50);
                }}
              >
                Show more active jobs
              </button>
            </div>
          )}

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

          {pendingOptimisticJobs.length === 0 &&
            visibleJobs.length === 0 &&
            inlineDone.length === 0 && (
              <div className="empty-cell">Delete a folder to watch the queue</div>
            )}
        </div>
      </div>
    </div>
  );
}
