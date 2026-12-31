import type Database from "better-sqlite3";
import { TEXT_INDEX, UNSPACED_INDEX } from "./index-file.ts";
import { reading } from "./shape.ts";
import { closeUp, isUnspaced, spreadQuery } from "./unspaced.ts";

export interface Filters {
  site?: string | undefined;
  tags?: readonly string[] | undefined;
  since?: string | undefined;
  until?: string | undefined;
  allVersions?: boolean | undefined;
  limit?: number | undefined;
}

export interface SearchOptions extends Filters {
  raw?: boolean | undefined;
  mark?: { open: string; close: string } | undefined;
  snippetWords?: number | undefined;
}

export interface PageRecord {
  id: string;
  dir: string;
  url: string;
  canonicalUrl: string | null;
  title: string;
  byline: string | null;
  site: string | null;
  excerpt: string | null;
  lang: string | null;
  capturedAt: string;
  versionOf: string | null;
  version: number;
  versions: number;
  tags: string[];
  bytes: number;
  hasReader: boolean;
}

export interface SearchHit extends PageRecord {
  snippet: string;
  score: number;
}

export class QueryError extends Error {}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function toFtsQuery(query: string): string {
  const parts: string[] = [];
  for (const m of query.matchAll(/"([^"]*)"?|(\S+)/g)) {
    if (m[1] !== undefined) {
      if (/[\p{L}\p{N}]/u.test(m[1])) parts.push(`"${m[1].replace(/"/g, '""')}"`);
      continue;
    }
    const word = m[2]!;
    if (word === "OR" || word === "AND" || word === "NOT") {
      parts.push(word);
      continue;
    }
    const prefix = word.endsWith("*");
    const bare = prefix ? word.replace(/\*+$/, "") : word;
    if (!/[\p{L}\p{N}]/u.test(bare)) continue;
    parts.push(`"${bare.replace(/"/g, '""')}"${prefix ? "*" : ""}`);
  }
  const operator = (p: string | undefined) => p !== undefined && /^(OR|AND|NOT)$/.test(p);
  const strayNot = parts.some((p, i) => p === "NOT" && (!parts.slice(0, i).some((q) => !operator(q)) || parts[i - 1] === "OR" || operator(parts[i + 1]) || i === parts.length - 1));
  if (strayNot) throw new QueryError(`NOT needs a word on each side: ${query}`);
  while (parts.length && operator(parts[0])) parts.shift();
  while (parts.length && operator(parts[parts.length - 1])) parts.pop();
  const out = parts.filter((p, i) => !(operator(p) && operator(parts[i + 1])));
  if (!out.length) throw new QueryError(`nothing to search for in: ${query}`);
  return withExclusionsLast(out);
}

function withExclusionsLast(parts: readonly string[]): string {
  const groups: Array<{ wanted: string[]; excluded: string[] }> = [{ wanted: [], excluded: [] }];
  for (const [i, part] of parts.entries()) {
    if (part === "OR") groups.push({ wanted: [], excluded: [] });
    else if (part !== "NOT") groups.at(-1)![parts[i - 1] === "NOT" ? "excluded" : "wanted"].push(part);
  }
  return groups.map((g) => [g.wanted.join(" "), ...g.excluded].join(" NOT ")).join(" OR ");
}

function where(filters: Filters, alias: string): { sql: string[]; params: unknown[] } {
  const sql: string[] = [];
  const params: unknown[] = [];
  if (!filters.allVersions) sql.push(`${alias}.version = ${alias}.versions`);
  if (filters.site) {
    sql.push(`(lower(${alias}.site) = lower(?) OR ${alias}.host = lower(?))`);
    params.push(filters.site, filters.site);
  }
  for (const tag of filters.tags ?? []) {
    sql.push(`EXISTS (SELECT 1 FROM json_each(${alias}.tags) WHERE json_each.value = ?)`);
    params.push(tag);
  }
  for (const [key, op] of [["since", ">="], ["until", "<="]] as const) {
    const at = filters[key];
    if (at === undefined) continue;
    const instant = at.includes("T");
    const start = instant ? at : `${at}T00:00:00.000Z`;
    if (!DAY.test(at.split("T")[0]!) || Number.isNaN(Date.parse(start)) || new Date(start).toISOString() !== start) throw new QueryError(`--${key} takes a day as YYYY-MM-DD: ${at}`);
    sql.push(`${instant ? `${alias}.captured_at` : `substr(${alias}.captured_at, 1, 10)`} ${op} ?`);
    params.push(at);
  }
  return { sql, params };
}

const COLUMNS = `v.id, v.dir, v.url, v.canonical_url AS canonicalUrl, v.title, v.byline, v.site, v.excerpt, v.lang,
  v.captured_at AS capturedAt, v.version_of AS versionOf, v.version, v.versions, v.tags, v.bytes, v.has_reader AS hasReader`;

type Row = Omit<PageRecord, "tags" | "hasReader"> & { tags: string; hasReader: number };

function toRecord<T extends Row>(row: T): Omit<T, "tags" | "hasReader"> & { tags: string[]; hasReader: boolean } {
  return { ...row, tags: JSON.parse(row.tags) as string[], hasReader: row.hasReader === 1 };
}

function limitOf(filters: Filters): number {
  const n = filters.limit ?? -1;
  if (!Number.isSafeInteger(n)) throw new QueryError(`--limit takes a whole number: ${n}`);
  return n;
}

export function listPages(db: Database.Database, filters: Filters = {}): PageRecord[] {
  const w = where(filters, "v");
  const rows = reading(db, () =>
    db
      .prepare(`SELECT ${COLUMNS} FROM page_versions v ${w.sql.length ? `WHERE ${w.sql.join(" AND ")}` : ""} ORDER BY v.captured_at DESC, v.is_whole DESC, v.id DESC LIMIT ?`)
      .all(...w.params, limitOf(filters)),
  ) as Row[];
  return rows.map(toRecord);
}

const MOST_SNIPPET_WORDS = 64;
const LEAST_RARITY = 1e-6;

const hitsIn = (index: string, query: string, terms = ""): string => `SELECT ${terms && "terms.*, "}${index}.rowid AS page, bm25(${index}, 10.0, 2.0, 2.0, 1.0) AS score FROM ${terms}${index} WHERE ${index} MATCH ${query}`;
const rarity = (index: string, pages: string): string => `max(@leastRarity, ln((SELECT count(*) + 1 FROM ${index}_docsize) / (${pages} + 0.5) - 1))`;
const termsOf = (match: string, isRaw: boolean | undefined): string =>
  JSON.stringify((isRaw ? [match] : match.match(/(?:NOT )?"(?:[^"]|"")*"\*?/g)!.filter((term) => !term.startsWith("NOT"))).map((term) => ({ match: term, spread: spreadQuery(term), unspaced: isUnspaced(term) })));
const snippetsIn = (index: string, query: string, place: string, words: number): string =>
  `SELECT ${place} AS place, snippet(${index}, -1, @open, @close, '…', ${words}) AS snippet FROM ${index} WHERE ${index} MATCH ${query} AND ${place} IN (SELECT place FROM chosen)`;

export function searchPages(db: Database.Database, query: string, opts: SearchOptions = {}): SearchHit[] {
  if (query.includes("\0")) throw new QueryError("a search cannot contain a NUL character");
  const match = opts.raw ? query : toFtsQuery(query);
  const mark = opts.mark ?? { open: "[", close: "]" };
  const words = Math.min(MOST_SNIPPET_WORDS, Math.max(1, opts.snippetWords ?? 16));
  const w = where(opts, "v");
  const sql = `
    WITH spaced AS MATERIALIZED (${hitsIn(TEXT_INDEX, "@match")}),
         terms AS MATERIALIZED (SELECT key AS term, value ->> 'match' AS match, value ->> 'spread' AS spread, value ->> 'unspaced' AS isUnspaced FROM json_each(@terms)),
         found AS MATERIALIZED (${hitsIn(UNSPACED_INDEX, "terms.spread", "terms CROSS JOIN ")}),
         counts AS MATERIALIZED (SELECT term, count(*) AS pages, iif(isUnspaced, count(*), (SELECT count(*) FROM ${TEXT_INDEX} WHERE ${TEXT_INDEX} MATCH found.match)) AS inAll FROM found GROUP BY term),
         weights AS MATERIALIZED (SELECT term, ${rarity(TEXT_INDEX, "inAll")} / ${rarity(UNSPACED_INDEX, "pages")} AS weight FROM counts),
         weighed AS MATERIALIZED (SELECT page, sum(score * weight) AS score FROM found JOIN weights USING (term) GROUP BY page),
         unspaced AS MATERIALIZED (SELECT rowid AS page, weighed.score FROM ${UNSPACED_INDEX} JOIN weighed ON page = +rowid WHERE ${UNSPACED_INDEX} MATCH @spread),
         hits AS (
           SELECT page AS place, score FROM spaced WHERE page NOT IN (SELECT id FROM ${UNSPACED_INDEX}_docsize) OR (@spacedFirst AND page IN (SELECT page FROM unspaced))
           UNION ALL
           SELECT -page, score FROM unspaced WHERE NOT (@spacedFirst AND page IN (SELECT page FROM spaced))),
         chosen AS MATERIALIZED (
           SELECT ${COLUMNS}, hits.score, hits.place
           FROM hits JOIN page_versions v ON v.rowid = abs(hits.place)
           ${w.sql.length ? `WHERE ${w.sql.join(" AND ")}` : ""}
           ORDER BY hits.score, v.captured_at DESC, v.is_whole DESC, v.id
           LIMIT ?),
         snippets AS MATERIALIZED (
           ${snippetsIn(TEXT_INDEX, "@match", "+rowid", words)}
           UNION ALL
           ${snippetsIn(UNSPACED_INDEX, "@spread", "-rowid", Math.min(MOST_SNIPPET_WORDS, words * 2))})
    SELECT * FROM chosen JOIN snippets USING (place) ORDER BY score, capturedAt DESC, (SELECT is_whole FROM pages WHERE rowid = abs(place)) DESC, id`;
  let rows: Array<Row & { snippet: string; score: number; place: number }>;
  try {
    rows = reading(db, () => db.prepare(sql).all({ open: mark.open, close: mark.close, match, spread: spreadQuery(match), spacedFirst: isUnspaced(match) ? 0 : 1, terms: termsOf(match, opts.raw), leastRarity: opts.raw && /\bOR\b/.test(match) ? 1 : LEAST_RARITY }, ...w.params, limitOf(opts))) as typeof rows;
  } catch (err) {
    if (opts.raw && (err as { code?: string }).code === "SQLITE_ERROR") throw new QueryError(`not an FTS5 query: ${query} (${(err as Error).message})`, { cause: err });
    throw err;
  }
  return rows.map(({ place, ...row }) => toRecord(place < 0 ? { ...row, snippet: closeUp(row.snippet) } : row));
}

export function findPage(db: Database.Database, idOrPrefix: string): PageRecord {
  const key = idOrPrefix.trim().toLowerCase();
  if (!/^[0-9a-z]{4,12}$/.test(key)) throw new QueryError(`not a page id: ${idOrPrefix}`);
  return reading(db, () => {
    const found = db.prepare("SELECT id, url_key AS urlKey FROM pages WHERE id >= ? AND id < ? ORDER BY id LIMIT 2").all(key, `${key}{`) as Array<{ id: string; urlKey: string }>;
    if (found.length === 0) throw new QueryError(`no page with id ${idOrPrefix}`);
    if (found.length > 1) throw new QueryError(`more than one page id starts with ${idOrPrefix}`);
    return toRecord(db.prepare(`SELECT ${COLUMNS} FROM page_versions v WHERE v.url_key = ? AND v.id = ?`).get(found[0]!.urlKey, found[0]!.id) as Row);
  });
}

export interface Facet {
  name: string;
  count: number;
}

export interface Facets {
  sites: Facet[];
  tags: Facet[];
}

export const listFacets = (db: Database.Database): Facets => reading(db, () => readFacets(db));

function readFacets(db: Database.Database): Facets {
  const sites = db
    .prepare(
      `WITH newest AS MATERIALIZED (SELECT v.id, nullif(v.site, '') AS site, v.host FROM page_versions v WHERE v.version = v.versions),
            names AS (SELECT min(coalesce(site, host)) AS name FROM newest WHERE coalesce(site, host) IS NOT NULL GROUP BY lower(coalesce(site, host))),
            matches AS (SELECT id, lower(site) AS key FROM newest UNION SELECT id, host FROM newest),
            counts AS (SELECT key, COUNT(*) AS count FROM matches GROUP BY key)
       SELECT name, count FROM names JOIN counts ON key = lower(name) ORDER BY count DESC, lower(name), name`,
    )
    .all() as Facet[];
  const tags = db
    .prepare(
      `SELECT t.value AS name, COUNT(*) AS count FROM page_versions v, json_each(v.tags) t
       WHERE v.version = v.versions GROUP BY t.value ORDER BY count DESC, lower(name), name`,
    )
    .all() as Facet[];
  return { sites, tags };
}
