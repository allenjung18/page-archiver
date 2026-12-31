import { useCallback, useRef, useState } from "react";
import type { Query } from "./api.ts";
import { Failure, Notices } from "./Errors.tsx";
import { Filters } from "./Filters.tsx";
import { Results } from "./Results.tsx";
import { useFilters } from "./useFilters.ts";
import { jobKey, useJobs } from "./useJobs.ts";
import { useList } from "./useList.ts";
import { Viewer, type View } from "./Viewer.tsx";

const EMPTY: Query = { q: "", site: "", tag: "", since: "", until: "", all: false };

export function App() {
  const [query, setQuery] = useState<Query>(EMPTY);
  const [selected, setSelected] = useState<{ id: string; key: string } | null>(null);
  const [view, setView] = useState<View>("original");
  const [generation, setGeneration] = useState(0);
  const [pagesGone, setPagesGone] = useState(0);
  const main = useRef<HTMLElement>(null);

  const refresh = useCallback(() => setGeneration((g) => g + 1), []);
  const pageGone = useCallback(() => setPagesGone((n) => n + 1), []);

  const { jobs, notices, keepNotice, runJob } = useJobs(refresh, (id, next) => setSelected((current) => (current?.id !== id ? current : next === null ? null : { ...current, id: next })));
  const { results, listError } = useList(query, generation, pagesGone);
  const { facets, facetsError } = useFilters(generation, pagesGone);

  const open = (id: string, key: string) => {
    if (id === selected?.id) refresh();
    setSelected({ id, key });
    keepNotice(key);
    main.current?.scrollIntoView();
  };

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
        <Results results={results} failed={listError !== null} selected={selected?.id ?? null} onOpen={(p) => open(p.id, jobKey(p))} />
      </aside>
      <main ref={main}>
        <Notices notices={notices} />
        {selected ? (
          <Viewer key={selected.key} id={selected.id} generation={generation} view={view} jobs={jobs} onView={setView} onOpen={open} onRetry={refresh} onGone={pageGone} onJob={(page, label, job) => void runJob(page, label, job)} />
        ) : (
          <section className="viewer empty">Choose a page to read it.</section>
        )}
      </main>
    </div>
  );
}
