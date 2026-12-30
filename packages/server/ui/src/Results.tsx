import * as api from "./api.ts";
import type { Hit, PageRecord } from "./api.ts";
import { day } from "./dates.ts";
import type { Listing } from "./useList.ts";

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

interface ResultsProps {
  results: Listing | null;
  failed: boolean;
  selected: string | null;
  onOpen: (page: PageRecord | Hit) => void;
}

export function Results({ results, failed, selected, onOpen }: ResultsProps) {
  return (
    <>
      <p className="hint" role="status">
        {results === null ? (
          !failed && "Loading…"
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
            <ResultItem key={p.id} page={p} selected={p.id === selected} onOpen={() => onOpen(p)} />
          ))}
        </ul>
      )}
    </>
  );
}
