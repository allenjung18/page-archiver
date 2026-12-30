import { useEffect, useState, type FormEvent } from "react";
import * as api from "./api.ts";
import type { PageRecord, VersionRef } from "./api.ts";
import { day } from "./dates.ts";
import { Failure, retrying, type LoadError } from "./Errors.tsx";
import { jobKey, type Job } from "./useJobs.ts";

export type View = "original" | "reader";

const GONE = "This page is no longer in the archive.";

function Copy({ src, title }: { src: string; title: string }) {
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const onLoad = () => {
    if (loaded) setAttempt((n) => n + 1);
    setLoaded(!loaded);
  };
  return (
    <>
      <p className="hint copy-note" role="status">
        {attempt > 0 && "Links do not open inside a saved copy, so it was loaded again. The page's own address is above."}
      </p>
      <iframe key={attempt} inert={!loaded} title={title} src={src} sandbox="" referrerPolicy="no-referrer" onLoad={onLoad} />
    </>
  );
}

interface ViewerProps {
  id: string;
  generation: number;
  view: View;
  jobs: Record<string, string | undefined>;
  onView: (view: View) => void;
  onOpen: (id: string, key: string) => void;
  onRetry: () => void;
  onGone: () => void;
  onJob: (page: PageRecord, label: string, job: Job) => void;
}

export function Viewer({ id, generation, view, jobs, onView, onOpen, onRetry, onGone, onJob }: ViewerProps) {
  const [data, setData] = useState<{ page: PageRecord; versions: VersionRef[] } | null>(null);
  const [failure, setFailure] = useState<LoadError | null>(null);
  const [confirming, setConfirming] = useState<boolean | null>(null);
  const [newTag, setNewTag] = useState("");
  const [presses, setPresses] = useState(0);

  useEffect(() => {
    let live = true;
    setFailure(retrying);
    api
      .page(id)
      .then((d) => {
        if (!live) return;
        setData(d);
        setFailure(null);
        if (!d.page.hasReader) onView("original");
      })
      .catch((e: Error) => {
        const gone = e instanceof api.ApiError && e.status === 404;
        if (gone) onGone();
        if (!live) return;
        const takesFocus = gone && !!document.activeElement?.closest(`.viewer, [data-id="${id}"]`);
        setFailure({ message: gone ? GONE : e.message, retrying: false, attempt: generation, gone, takesFocus });
        if (gone) setData(null);
      });
    return () => {
      live = false;
    };
  }, [id, generation, onView, onGone]);

  const failed = failure && <Failure error={failure} onRetry={onRetry} />;
  if (!data) return <section className="viewer empty">{failed || "Loading…"}</section>;
  const { page, versions } = data;
  const busy = jobs[jobKey(page)];

  const show = (v: View) => {
    onView(v);
    setPresses((n) => n + 1);
  };

  const changeTags = (add: string[], remove: string[]) =>
    onJob(page, "Tagging…", async () => {
      const p = await api.tag(page.id, add, remove);
      setData({ page: p, versions });
      setNewTag((typed) => (add.includes(typed.trim()) ? "" : typed));
      return { next: p.id };
    });

  const recapture = async () => {
    const { page: next, warnings } = await api.recapture(page.id);
    return { next: next.id, warnings };
  };

  const addTag = (e: FormEvent) => {
    e.preventDefault();
    const t = newTag.trim();
    if (t) changeTags([t], []);
  };

  return (
    <section className="viewer" aria-label="Page">
      {failed}
      <header className="viewer-head">
        <div className="viewer-title">
          <h2>{page.title || page.url}</h2>
          <p className="meta">
            <a href={page.url} target="_blank" rel="noreferrer noopener">
              {page.url}
            </a>{" "}
            · captured {new Date(page.capturedAt).toLocaleString()}
            {page.versions > 1 && ` · version ${page.version} of ${page.versions}`}
          </p>
          {versions.length > 1 && (
            <p className="versions">
              Versions:{" "}
              {versions.map((v) => (
                <button key={v.id} type="button" className="link" disabled={v.id === page.id} onClick={() => onOpen(v.id, jobKey(page))}>
                  v{v.version} ({day(v.capturedAt)})
                </button>
              ))}
            </p>
          )}
        </div>
        <div className="toolbar">
          <div className="toggle" role="group" aria-label="Copy to show">
            <button type="button" aria-pressed={view === "original"} onClick={() => show("original")}>
              Original
            </button>
            <button type="button" aria-pressed={view === "reader"} disabled={!page.hasReader} title={page.hasReader ? undefined : "This capture has no reader copy"} onClick={() => show("reader")}>
              Reader
            </button>
          </div>
          <button type="button" disabled={busy !== undefined} onClick={() => onJob(page, "Capturing…", recapture)}>
            Re-capture
          </button>
          {confirming ? (
            <span className="confirm">
              Delete this capture?{" "}
              <button
                type="button"
                className="danger"
                disabled={busy !== undefined}
                onClick={() =>
                  onJob(page, "Deleting…", async () => {
                    await api.remove(page.id);
                    return { next: null };
                  })
                }
              >
                Yes, delete
              </button>
              <button type="button" autoFocus onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </span>
          ) : (
            <button type="button" className="danger" autoFocus={confirming === false} onClick={() => setConfirming(true)}>
              Delete
            </button>
          )}
          <span className="busy" role="status">
            {busy}
          </span>
        </div>
        <div className="tag-editor">
          {page.tags.map((t) => (
            <span key={t} className="tag">
              {t}
              <button type="button" aria-label={`Remove tag ${t}`} disabled={busy !== undefined} onClick={() => changeTags([], [t])}>
                ×
              </button>
            </span>
          ))}
          <form onSubmit={addTag}>
            <input aria-label="New tag" placeholder="add a tag" value={newTag} onChange={(e) => setNewTag(e.target.value)} />
            <button type="submit" disabled={busy !== undefined}>
              Add
            </button>
          </form>
        </div>
      </header>
      <Copy key={`${view}/${presses}`} title={`${view === "reader" ? "Reader copy" : "Archived page"}: ${page.title}`} src={`/archive/${page.id}/${view}`} />
    </section>
  );
}
