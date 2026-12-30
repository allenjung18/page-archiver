import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ARCHIVE_FILE, capture, importHtml, normalizeTags, readSavedHeader, writeCapture, type Archive, type CaptureOptions } from "@page-archiver/core";
import type Database from "better-sqlite3";
import { openIndex, rebuildIndex, setIndexedTags, type Index, type RebuildReport } from "./db.ts";
import { keepWhole, listedTwin, removePage, settleDeletes } from "./deletes.ts";
import { AlreadySavedError, firstLine, LibraryError, REINDEX_AGAIN, REPAIR } from "./errors.ts";
import { captureFolder, isLibrary, type Skipped } from "./layout.ts";
import { markName } from "./mark-names.ts";
import { beingWritten, eraseMark, eraseMarked, writeCarried, writeFlushed, type Carried } from "./marks.ts";
import { listSaved, settleSaves, writeTags } from "./saves.ts";
import { findPage, listFacets, listPages, searchPages, type Facets, type Filters, type PageRecord, type SearchHit, type SearchOptions } from "./search.ts";
import { LATEST, previousVersion, versionsOf, type VersionRef } from "./versions.ts";

export { AlreadySavedError, type LibraryErrorKind } from "./errors.ts";

export type SaveOptions = Omit<CaptureOptions, "outDir" | "outFile" | "versionOf">;

export interface ImportFileOptions {
  url?: string | undefined;
  tags?: readonly string[] | undefined;
}

export interface ImportHtmlOptions extends ImportFileOptions {
  savedAt?: Date | undefined;
  source?: string | undefined;
}

export interface LibraryOptions {
  capture?: typeof capture | undefined;
  busyTimeoutMs?: number | undefined;
  settleOnOpen?: boolean | undefined;
  mustExist?: boolean | undefined;
}

export interface Library {
  readonly root: string;
  readonly db: Database.Database;
  add(archive: Archive): Promise<PageRecord>;
  save(url: string, opts?: SaveOptions): Promise<{ archive: Archive; page: PageRecord }>;
  importFile(file: string, opts?: ImportFileOptions): Promise<PageRecord>;
  importHtml(html: string, opts?: ImportHtmlOptions): Promise<{ archive: Archive; page: PageRecord }>;
  list(filters?: Filters): PageRecord[];
  search(query: string, opts?: SearchOptions): SearchHit[];
  get(idOrPrefix: string): PageRecord;
  versions(url: string): VersionRef[];
  facets(): Facets;
  remove(idOrPrefix: string): PageRecord;
  tag(idOrPrefix: string, add: readonly string[], remove?: readonly string[]): PageRecord;
  pathOf(page: PageRecord, file?: string): string;
  reindex(): RebuildReport;
  close(): void;
}

function skipAdvice(root: string, { dir, usedBy }: Skipped): string {
  if (!usedBy) return `${REPAIR}, ${REINDEX_AGAIN}`;
  return existsSync(join(root, usedBy)) ? `${keepWhole(root, dir, usedBy)}, ${REINDEX_AGAIN}` : "that folder is gone now: run pa reindex again";
}

function isGoneOrListed(db: Database.Database, root: string, { dir, usedBy }: Skipped): boolean {
  if (!existsSync(join(root, dir))) return true;
  return usedBy === undefined && db.prepare("SELECT 1 FROM pages WHERE dir = ?").get(dir) !== undefined;
}

const settleAll = (db: Database.Database, root: string): Skipped[] => [...settleDeletes(db, root), ...settleSaves(db, root)];

function settleUnlessBusy(db: Database.Database, root: string): void {
  const timeout = db.pragma("busy_timeout", { simple: true }) as number;
  db.pragma("busy_timeout = 0");
  try {
    settleAll(db, root);
  } catch {
    return;
  } finally {
    db.pragma(`busy_timeout = ${timeout}`);
  }
}

export function openLibrary(root: string, options: LibraryOptions = {}): Library {
  if (options.mustExist && !isLibrary(root)) throw new Error(`no library in ${root}: check the path, or save or import a page to start one there`);
  mkdirSync(root, { recursive: true });
  if (!statSync(root).isDirectory()) throw new Error(`not a directory: ${root}`);
  const index = openIndex(root, options.busyTimeoutMs);
  if (options.settleOnOpen !== false) settleUnlessBusy(index.db, root);
  let settled = index.db;
  const run: Index["run"] = (use) =>
    index.run((db) => {
      if (db !== settled) {
        settled = db;
        settleUnlessBusy(db, root);
      }
      return use(db);
    });
  const settlePending = () => run((db) => settleUnlessBusy(db, root));
  const find = (idOrPrefix: string) => run((db) => findPage(db, idOrPrefix));

  function tag(idOrPrefix: string, addTags: readonly string[], remove: readonly string[] = []): PageRecord {
    const drop = normalizeTags(remove);
    let saved = false;
    const change = (db: Database.Database): string => {
      const page = findPage(db, idOrPrefix);
      const tags = writeTags(root, page, addTags, drop);
      saved = true;
      setIndexedTags(db, page.id, tags);
      return page.id;
    };
    let id: string;
    try {
      id = run((db) => db.transaction(change).immediate(db));
    } catch (err) {
      if (!saved) throw err;
      throw new LibraryError("tags-unlisted", `tags saved, but not indexed (${firstLine(err)}): pa reindex lists them`, { cause: err });
    }
    return find(id);
  }

  function refuseSaved(twin: string, tags: readonly string[]): never {
    if (normalizeTags(tags).length) {
      try {
        tag(twin, tags);
      } catch (err) {
        throw new AlreadySavedError(twin, err);
      }
    }
    throw new AlreadySavedError(twin);
  }

  async function store(archive: Archive, carried?: Omit<Carried, "lost">): Promise<PageRecord> {
    const dir = captureFolder(archive.meta);
    const abs = join(root, dir);
    if (existsSync(abs)) throw new Error(`${dir} already exists in the library`);
    const mark = markName("saving", archive.meta.id, process.pid);
    if (carried) writeCarried(root, mark, { ...carried, lost: [] });
    writeFlushed(join(root, mark), dir);
    let ours = false;
    try {
      mkdirSync(dirname(abs), { recursive: true });
      mkdirSync(abs);
      ours = true;
      archive.files = await writeCapture(abs, archive);
    } catch (err) {
      try {
        if (ours) eraseMarked(root, dir);
      } catch (left) {
        throw new LibraryError("save-unerased", `${firstLine(err)}; ${dir} still holds part of the page: ${firstLine(left)}`, { cause: err });
      } finally {
        eraseMark(root, mark);
      }
      throw err;
    }
    archive.file = archive.files.archive;
    let listed: ReturnType<typeof listSaved>;
    try {
      listed = run((db) => listSaved(db, root, dir, archive.meta, mark, "here"));
    } catch (err) {
      if (!existsSync(abs)) {
        eraseMark(root, mark);
        throw new LibraryError("save-gone", `not saved: ${dir} is gone, as another process deleted it or the page is in the library already (${firstLine(err)})`, { cause: err });
      }
      throw new LibraryError("saved-unlisted", `saved to ${dir}, but not indexed (${firstLine(err)}): pa reindex adds it`, { cause: err });
    }
    eraseMark(root, mark);
    if (listed.twin) refuseSaved(listed.twin, listed.tagged ? [] : carried ? carried.own : archive.meta.tags);
    return find(archive.meta.id);
  }

  const add = (archive: Archive): Promise<PageRecord> => store(archive);

  async function importText(html: string, opts: ImportHtmlOptions = {}): Promise<{ archive: Archive; page: PageRecord }> {
    settlePending();
    const header = readSavedHeader(html);
    const url = opts.url ?? header?.url ?? undefined;
    const savedAt = header?.savedAt ?? opts.savedAt ?? new Date();
    const prev = url ? run((db) => previousVersion(db, url, savedAt.toISOString())) : null;
    const had = prev ? find(prev.id).tags : [];
    const own = normalizeTags(opts.tags ?? []);
    const archive = importHtml(html, { url: opts.url, savedAt, tags: [...had, ...own], source: opts.source, ...(prev ? { versionOf: prev.id } : {}) });
    const twin = run((db) => listedTwin(db, root, archive.meta));
    if (twin) refuseSaved(twin, own);
    return { archive, page: await store(archive, { had, own, from: prev?.id ?? null, fromLatest: false }) };
  }

  return {
    root,
    get db() {
      return index.db;
    },
    add,
    async save(url, opts = {}) {
      settlePending();
      const prev = run((db) => previousVersion(db, url, LATEST));
      const extras = { reader: true, mhtml: true, png: true, pdf: true, ...opts.extras };
      const had = prev ? find(prev.id).tags : [];
      const own = normalizeTags(opts.tags ?? []);
      const archive = await (options.capture ?? capture)(url, { ...opts, extras, tags: [...had, ...own], ...(prev ? { versionOf: prev.id } : {}) });
      return { archive, page: await store(archive, { had, own, from: prev?.id ?? null, fromLatest: true }) };
    },
    async importFile(file, opts = {}) {
      const html = readFileSync(file, "utf8");
      return (await importText(html, { ...opts, savedAt: statSync(file).mtime, source: basename(file) })).page;
    },
    importHtml: importText,
    list: (filters) => run((db) => listPages(db, filters)),
    search: (query, opts) => run((db) => searchPages(db, query, opts)),
    get: find,
    versions: (url) => run((db) => versionsOf(db, url)),
    facets: () => run(listFacets),
    remove: (idOrPrefix) => removePage(run, root, find(idOrPrefix).id),
    tag,
    pathOf: (page, file = ARCHIVE_FILE) => join(root, page.dir, file),
    reindex: () =>
      run((db) => {
        const deletes = settleDeletes(db, root);
        const scanned = rebuildIndex(db, root).skipped;
        const saves = settleSaves(db, root);
        const writing = beingWritten(root);
        const skipped = scanned
          .filter((found) => !writing.has(found.dir) && !isGoneOrListed(db, root, found))
          .map((found) => ({ dir: found.dir, reason: `${found.reason.split("\n")[0]}; ${skipAdvice(root, found)}` }));
        const indexed = db.prepare("SELECT count(*) FROM pages").pluck().get() as number;
        return { indexed, skipped: [...deletes, ...saves, ...skipped] };
      }),
    close: () => index.close(),
  };
}
