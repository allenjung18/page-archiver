import { useEffect, useRef, useState, type FormEvent } from "react";
import * as api from "./api.ts";
import type { PageRecord, VersionRef } from "./api.ts";
import { day } from "./dates.ts";
import { Failure, retrying, type LoadError } from "./Errors.tsx";
import { jobKey, type Job } from "./useJobs.ts";

export type View = "original" | "reader";

const GONE = "This page is no longer in the archive.";

function Copy({ src, title, generation }: { src: string; title: string; generation: number }) {
  const [attempt, setAttempt] = useState(0);
  const [tries, setTries] = useState(0);
  const [allowed, setAllowed] = useState<string | null>(null);
  const [failure, setFailure] = useState<LoadError | null>(null);
  const [loaded, setLoaded] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const isRefused = useRef(false);
  const refusal = useRef<HTMLParagraphElement>(null);
  const hadFocus = useRef(false);
  const turn = `${attempt}/${tries}`;

  useEffect(() => {
    let live = true;
    setFailure(retrying);
    api
      .mayShow(src)
      .then(() => {
        if (!live) return;
        isRefused.current = false;
        hadFocus.current = refusal.current?.contains(document.activeElement) ?? false;
        setAllowed(turn);
        setFailure(null);
      })
      .catch((e: Error) => {
        if (!live) return;
        isRefused.current = true;
        setFailure({ message: e.message, retrying: false, attempt: tries });
      });
    return () => {
      live = false;
    };
  }, [src, turn, tries]);

  useEffect(() => {
    if (isRefused.current) setTries((n) => n + 1);
  }, [generation]);

  useEffect(() => {
    if (!loaded || !hadFocus.current) return;
    hadFocus.current = false;
    if (document.activeElement === document.body) frame.current?.focus();
  }, [loaded]);

  const isShown = allowed === turn;
  const onLoad = () => {
    if (loaded) setAttempt((n) => n + 1);
    setLoaded(!loaded);
  };
  return (
    <>
      <p className="hint copy-note" role="status">
        {attempt > 0 && isShown && "Links do not open inside a saved copy, so it was loaded again. The page's own address is above."}
      </p>
      {failure && <Failure error={failure} what="This copy cannot be shown" boxRef={refusal} onRetry={() => setTries((n) => n + 1)} />}
      {isShown && <iframe key={turn} ref={frame} inert={!loaded} title={title} src={src} sandbox="" referrerPolicy="no-referrer" onLoad={onLoad} />}
    </>
  );
}

function DeleteButton({ disabled, onDelete }: { disabled: boolean; onDelete: () => void }) {
  const [confirming, setConfirming] = useState<boolean | null>(null);
  if (!confirming) {
    return (
      <button type="button" className="danger" autoFocus={confirming === false} onClick={() => setConfirming(true)}>
        Delete
      </button>
    );
  }
  return (
    <span className="confirm">
      Delete this capture?{" "}
      <button type="button" className="danger" disabled={disabled} onClick={onDelete}>
        Yes, delete
      </button>
      <button type="button" autoFocus onClick={() => setConfirming(false)}>
        Cancel
      </button>
    </span>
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
  const [failure, setFailure] = useState<(LoadError & { id: string }) | null>(null);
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
        setFailure({ id, message: gone ? GONE : e.message, retrying: false, attempt: generation, gone, takesFocus });
        setData((d) => (gone || d?.page.id !== id ? null : d));
      });
    return () => {
      live = false;
    };
  }, [id, generation, onView, onGone]);

  const failed = failure?.id === id && <Failure error={failure} onRetry={onRetry} />;
  if (!data) return <section className="viewer empty">{failed || "Loading…"}</section>;
  const { page, versions } = data;
  const busy = jobs[jobKey(page)];
  const locked = busy !== undefined || page.id !== id;

  const show = (v: View) => {
    onView(v);
    setPresses((n) => n + 1);
  };

  const changeTags = (add: string[], remove: string[]) =>
    onJob(page, "Tagging…", async () => {
      const p = await api.tag(page.id, add, remove);
      setData((d) => (d?.page.id === p.id ? { ...d, page: p } : d));
      setNewTag((typed) => (add.includes(typed.trim()) ? "" : typed));
      return { next: p.id };
    });

  const recapture = async () => {
    const { page: next, warnings } = await api.recapture(page.id);
    return { next: next.id, warnings };
  };

  const remove = async () => {
    await api.remove(page.id);
    return { next: null };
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
                <button key={v.id} type="button" className="link" disabled={v.id === id} onClick={() => onOpen(v.id, jobKey(page))}>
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
          <button type="button" disabled={locked} onClick={() => onJob(page, "Capturing…", recapture)}>
            Re-capture
          </button>
          <DeleteButton key={page.id} disabled={locked} onDelete={() => onJob(page, "Deleting…", remove)} />
          <span className="busy" role="status">
            {page.id === id ? busy : "Loading…"}
          </span>
        </div>
        <div className="tag-editor">
          {page.tags.map((t) => (
            <span key={t} className="tag">
              {t}
              <button type="button" aria-label={`Remove tag ${t}`} disabled={locked} onClick={() => changeTags([], [t])}>
                ×
              </button>
            </span>
          ))}
          <form onSubmit={addTag}>
            <input aria-label="New tag" placeholder="add a tag" value={newTag} onChange={(e) => setNewTag(e.target.value)} />
            <button type="submit" disabled={locked}>
              Add
            </button>
          </form>
        </div>
      </header>
      <Copy key={`${page.id}/${view}/${presses}`} title={`${view === "reader" ? "Reader copy" : "Archived page"}: ${page.title}`} src={`/archive/${page.id}/${view}`} generation={generation} />
    </section>
  );
}
