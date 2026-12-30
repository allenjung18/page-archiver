import type { Facet, Facets, Query } from "./api.ts";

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

export function Filters({ query, facets, onChange }: { query: Query; facets: Facets; onChange: (q: Query) => void }) {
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
