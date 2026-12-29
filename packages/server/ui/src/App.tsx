import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import * as api from "./api.ts";
import type { Facet, Facets, Hit, PageRecord, Query, VersionRef } from "./api.ts";

type View = "original" | "reader";

const EMPTY: Query = { q: "", site: "", tag: "", since: "", until: "", all: false };

function day(iso: string): string {
  const d = new Date(iso);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function Snippet({ hit }: { hit: Hit }) {
  return (
    <p className="snippet" data-testid="snippet">
      {hit.snippet.map((s, i) => (s.hit ? <mark key={i}>{s.text}</mark> : <span key={i}>{s.text}</span>))}
    </p>
  );
}

function FacetOptions({ facets, value }: { facets: Facet[]; value: string }) {
  return (
    <>
      {value && !facets.some((f) => f.name === value) && <option value={value}>{value}</option>}
      {facets.map((f) => (
        <option key={f.name} value={f.name}>
          {f.name} ({f.count})
        </option>
      ))}
    </>
  );
}

interface LoadError {
  message: string;
  retrying: boolean;
  attempt: number;
  gone?: boolean;
  takesFocus?: boolean;
}

const GONE = "This page is no longer in the archive.";

const retrying = (error: LoadError | null) => error && { ...error, retrying: true };

function Failure({ error, what, onRetry }: { error: LoadError; what?: string; onRetry: () => void }) {
  const box = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error.takesFocus) box.current?.focus();
  }, [error.takesFocus]);
  return (
    <p className="error" ref={box} tabIndex={-1}>
      <span key={error.attempt} role="alert">
        {what && `${what}: `}
        {error.message}
      </span>{" "}
      {!error.gone && (
        <button type="button" onClick={onRetry}>
          {error.retrying ? "Trying again…" : "Try again"}
        </button>
      )}
    </p>
  );
}

function Filters({ query, facets, onChange }: { query: Query; facets: Facets; onChange: (q: Query) => void }) {
  const set = <K extends keyof Query>(k: K, v: Query[K]) => onChange({ ...query, [k]: v });
  return (
    <div className="filters">
      <label>
        Site
        <select aria-label="Site" value={query.site} onChange={(e) => set("site", e.target.value)}>
          <option value="">All sites</option>
          <FacetOptions facets={facets.sites} value={query.site} />
        </select>
      </label>
      <label>
        Tag
        <select aria-label="Tag" value={query.tag} onChange={(e) => set("tag", e.target.value)}>
          <option value="">All tags</option>
          <FacetOptions facets={facets.tags} value={query.tag} />
        </select>
      </label>
      <label>
        From
        <input type="date" aria-label="From" value={query.since} onChange={(e) => set("since", e.target.value)} />
      </label>
      <label>
        To
        <input type="date" aria-label="To" value={query.until} onChange={(e) => set("until", e.target.value)} />
      </label>
      <label className="check">
        <input type="checkbox" checked={query.all} onChange={(e) => set("all", e.target.checked)} />
        Every version
      </label>
    </div>
  );
}

function ResultItem({ page, selected, onOpen }: { page: PageRecord | Hit; selected: boolean; onOpen: () => void }) {
  return (
    <li>
      <button type="button" className={selected ? "result selected" : "result"} aria-current={selected ? "true" : undefined} data-testid="result" data-id={page.id} onClick={onOpen}>
        <span className="title">{page.title || page.url}</span>
        <span className="meta">
          {page.site ?? hostOf(page.url)} · {day(page.capturedAt)}
          {page.versions > 1 ? ` · v${page.version}/${page.versions}` : ""}
        </span>
        {page.tags.length > 0 && (
          <span className="tags">
            {page.tags.map((t) => (
              <span key={t} className="tag">
                {t}
              </span>
            ))}
          </span>
        )}
        {api.isHit(page) && <Snippet hit={page} />}
      </button>
    </li>
  );
}

function jobKey(page: PageRecord): string {
  return page.url.split("#")[0]!;
}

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

interface Notice {
  error?: string | undefined;
  warnings?: string | undefined;
}

type Job = () => Promise<{ next: string | null; warnings?: string[] }>;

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

function Viewer({ id, generation, view, jobs, onView, onOpen, onRetry, onGone, onJob }: ViewerProps) {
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

export function App() {
  const [query, setQuery] = useState<Query>(EMPTY);
  const [results, setResults] = useState<{ query: Query; pages: Array<PageRecord | Hit> } | null>(null);
  const [facets, setFacets] = useState<Facets>({ sites: [], tags: [] });
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<View>("original");
  const [jobs, setJobs] = useState<Record<string, string | undefined>>({});
  const [notices, setNotices] = useState<Record<string, Notice | undefined>>({});
  const [listError, setListError] = useState<LoadError | null>(null);
  const [facetsError, setFacetsError] = useState<LoadError | null>(null);
  const [generation, setGeneration] = useState(0);
  const [pagesGone, setPagesGone] = useState(0);

  const main = useRef<HTMLElement>(null);
  const noticeBox = useRef<HTMLDivElement>(null);

  useEffect(() => {
    noticeBox.current?.scrollTo(0, 0);
  }, [notices]);

  const refresh = useCallback(() => setGeneration((g) => g + 1), []);
  const pageGone = useCallback(() => setPagesGone((n) => n + 1), []);

  const open = (id: string, key: string) => {
    if (id === selected) refresh();
    setSelected(id);
    setNotices((n) => ({ [key]: n[key] }));
    main.current?.scrollIntoView();
  };

  const runJob = async (page: PageRecord, label: string, job: Job) => {
    const key = jobKey(page);
    const name = page.title || page.url;
    const notify = (notice: Notice) => setNotices(({ [key]: old, ...others }) => ({ [key]: { ...old, ...notice }, ...others }));
    notify({ error: undefined });
    setJobs((j) => ({ ...j, [key]: label }));
    try {
      const { next, warnings } = await job();
      if (warnings) notify({ warnings: warnings.length > 0 ? [`${name}: the new version may be incomplete`, ...warnings].join("\n") : undefined });
      setSelected((current) => (current === page.id ? next : current));
    } catch (e) {
      notify({ error: `${name}: ${(e as Error).message}` });
    } finally {
      refresh();
      setJobs((j) => ({ ...j, [key]: undefined }));
    }
  };

  useEffect(() => {
    let live = true;
    setListError(retrying);
    const timer = setTimeout(() => {
      api
        .find(query)
        .then((pages) => {
          if (!live) return;
          setResults({ query, pages });
          setListError(null);
        })
        .catch((e: Error) => {
          if (!live) return;
          setResults((r) => (r?.query === query ? r : null));
          setListError({ message: e.message, retrying: false, attempt: generation });
        });
    }, query.q ? 150 : 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, generation, pagesGone]);

  useEffect(() => {
    let live = true;
    setFacetsError(retrying);
    api
      .facets()
      .then((f) => {
        if (!live) return;
        setFacets(f);
        setFacetsError(null);
      })
      .catch((e: Error) => live && setFacetsError({ message: e.message, retrying: false, attempt: generation }));
    return () => {
      live = false;
    };
  }, [generation, pagesGone]);

  return (
    <div className="app">
      <aside className="sidebar">
        <h1>Page archive</h1>
        <form role="search" onSubmit={(e) => e.preventDefault()}>
          <input type="search" aria-label="Search" placeholder="Search titles and text" value={query.q} onChange={(e) => setQuery({ ...query, q: e.target.value })} />
        </form>
        <Filters query={query} facets={facets} onChange={setQuery} />
        {listError && <Failure what="List" error={listError} onRetry={refresh} />}
        {facetsError && <Failure what="Filters" error={facetsError} onRetry={refresh} />}
        <p className="hint" role="status">
          {results === null ? (
            !listError && "Loading…"
          ) : results.pages.length === 0 ? (
            <span data-testid="no-results">
              {results.query.q || results.query.site || results.query.tag || results.query.since || results.query.until ? "Nothing matches." : "No pages yet. Save one with pa save <url>."}
            </span>
          ) : (
            <span data-testid="count">
              {results.pages.length} {results.query.all ? "capture" : "page"}
              {results.pages.length === 1 ? "" : "s"}
            </span>
          )}
        </p>
        {results !== null && results.pages.length > 0 && (
          <ul className="results" aria-label="Pages">
            {results.pages.map((p) => (
              <ResultItem key={p.id} page={p} selected={p.id === selected} onOpen={() => open(p.id, jobKey(p))} />
            ))}
          </ul>
        )}
      </aside>
      <main ref={main}>
        <div className="notices" ref={noticeBox}>
          {(["error", "warnings"] as const).flatMap((kind) =>
            Object.entries(notices).map(
              ([key, notice]) =>
                notice?.[kind] && (
                  <p key={`${kind} ${key}`} className="error" role="alert">
                    {notice[kind]}
                  </p>
                ),
            ),
          )}
        </div>
        {selected ? (
          <Viewer key={selected} id={selected} generation={generation} view={view} jobs={jobs} onView={setView} onOpen={open} onRetry={refresh} onGone={pageGone} onJob={(page, label, job) => void runJob(page, label, job)} />
        ) : (
          <section className="viewer empty">Choose a page to read it.</section>
        )}
      </main>
    </div>
  );
}
