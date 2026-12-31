import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ARCHIVE_FILE, capture, importHtml, normalizeTags, readSavedHeader, writeCapture, type Archive, type CaptureOptions } from "@page-archiver/core";
import type Database from "better-sqlite3";
import { openIndex, rebuildIndex, withoutWaiting, type Index, type RebuildReport } from "./db.ts";
import { keepWhole, listedTwin, removePage, settleDeletes } from "./deletes.ts";
import { AlreadySavedError, firstLine, LibraryError, REINDEX_AGAIN, REPAIR } from "./errors.ts";
import { captureFolder, isLibrary, pathIn, type Skipped } from "./layout.ts";
import { markName } from "./mark-names.ts";
import { beingWritten, eraseMark, eraseMarked, writeCarried, writeFlushed, type Carried } from "./marks.ts";
import { listSaved, settleSaves } from "./saves.ts";
import { findPage, listFacets, listPages, searchPages, type Facets, type Filters, type PageRecord, type SearchHit, type SearchOptions } from "./search.ts";
import { changeTags, settleTags } from "./tags.ts";
import { LATEST, previousVersion, versionsOf, type VersionRef } from "./versions.ts";

export { AlreadySavedError, isBusy, type LibraryErrorKind } from "./errors.ts";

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

export interface PageAndVersions {
  page: PageRecord;
  versions: VersionRef[];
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
  withVersions(idOrPrefix: string): PageAndVersions;
  facets(): Facets;
  remove(idOrPrefix: string): PageRecord;
  tag(idOrPrefix: string, add: readonly string[], remove?: readonly string[]): PageRecord;
  pathOf(page: PageRecord, file?: string): string;
  reindex(): RebuildReport;
  untilFree(): Promise<void>;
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

function settleAll(db: Database.Database, root: string): void {
  settleDeletes(db, root);
  settleSaves(db, root);
  settleTags(db, root);
}

function beginFrom(db: Database.Database, url: string, at: string): Pick<Carried, "had" | "from"> {
  const read = db.transaction(() => {
    const prev = previousVersion(db, url, at);
    return prev ? { from: prev.id, had: findPage(db, prev.id).tags } : { from: null, had: [] };
  });
  return read();
}

function settleUnlessBusy(db: Database.Database, root: string): void {
  try {
    withoutWaiting(db, () => settleAll(db, root));
  } catch {
    return;
  }
}

function reindexAll(db: Database.Database, root: string): RebuildReport {
  const deletes = settleDeletes(db, root);
  const scanned = rebuildIndex(db, root).skipped;
  const saves = settleSaves(db, root);
  const tags = settleTags(db, root);
  const writing = beingWritten(root);
  const skipped = scanned
    .filter((found) => !writing.has(found.dir) && !isGoneOrListed(db, root, found))
    .map((found) => ({ dir: found.dir, reason: `${found.reason.split("\n")[0]}; ${skipAdvice(root, found)}` }));
  const indexed = db.prepare("SELECT count(*) FROM pages").pluck().get() as number;
  return { indexed, skipped: [...deletes, ...saves, ...tags, ...skipped] };
}

function pageAndVersions(db: Database.Database, idOrPrefix: string): PageAndVersions {
  const read = db.transaction(() => {
    const page = findPage(db, idOrPrefix);
    return { page, versions: versionsOf(db, page.url) };
  });
  return read();
}

function readSource(file: string): { html: string; savedAt: Date; source: string; sourceSha256: string } {
  const bytes = readFileSync(file);
  return { html: bytes.toString("utf8"), savedAt: statSync(file).mtime, source: basename(file), sourceSha256: createHash("sha256").update(bytes).digest("hex") };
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

  const tag = (idOrPrefix: string, add: readonly string[], remove: readonly string[] = []): PageRecord => changeTags(run, root, idOrPrefix, add, remove);

  async function refuseSaved(twin: string, tags: readonly string[]): Promise<never> {
    if (normalizeTags(tags).length) {
      try {
        await index.untilFree();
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
      await index.untilFree();
      listed = run((db) => listSaved(db, root, dir, archive.meta, mark, "here"));
    } catch (err) {
      if (!existsSync(abs)) {
        eraseMark(root, mark);
        throw new LibraryError("save-gone", `not saved: ${dir} is gone, as another process deleted it or the page is in the library already (${firstLine(err)})`, { cause: err });
      }
      throw new LibraryError("saved-unlisted", `saved to ${dir}, but not indexed (${firstLine(err)}): pa reindex adds it`, { cause: err });
    }
    eraseMark(root, mark);
    if (listed.twin !== null) return refuseSaved(listed.twin, listed.tagged ? [] : carried ? carried.own : archive.meta.tags);
    return listed.page;
  }

  const add = (archive: Archive): Promise<PageRecord> => store(archive);

  async function importText(html: string, opts: ImportHtmlOptions & { sourceSha256?: string } = {}): Promise<{ archive: Archive; page: PageRecord }> {
    settlePending();
    const header = readSavedHeader(html);
    const url = opts.url ?? header?.url ?? undefined;
    const savedAt = header?.savedAt ?? opts.savedAt ?? new Date();
    const { had, from } = url ? run((db) => beginFrom(db, url, savedAt.toISOString())) : { had: [], from: null };
    const own = normalizeTags(opts.tags ?? []);
    const archive = importHtml(html, { url: opts.url, savedAt, tags: [...had, ...own], source: opts.source, sourceSha256: opts.sourceSha256, ...(from ? { versionOf: from } : {}) });
    const twin = run((db) => listedTwin(db, root, archive.meta));
    if (twin) return refuseSaved(twin, own);
    return { archive, page: await store(archive, { had, own, from, fromLatest: false }) };
  }

  return {
    root,
    get db() {
      return index.db;
    },
    add,
    async save(url, opts = {}) {
      settlePending();
      const { had, from } = run((db) => beginFrom(db, url, LATEST));
      const extras = { reader: true, mhtml: true, png: true, pdf: true, ...opts.extras };
      const own = normalizeTags(opts.tags ?? []);
      const archive = await (options.capture ?? capture)(url, { ...opts, extras, tags: [...had, ...own], ...(from ? { versionOf: from } : {}) });
      return { archive, page: await store(archive, { had, own, from, fromLatest: true }) };
    },
    async importFile(file, opts = {}) {
      const { html, ...source } = readSource(file);
      return (await importText(html, { ...opts, ...source })).page;
    },
    importHtml: importText,
    list: (filters) => run((db) => listPages(db, filters)),
    search: (query, opts) => run((db) => searchPages(db, query, opts)),
    get: find,
    versions: (url) => run((db) => versionsOf(db, url)),
    withVersions: (idOrPrefix) => run((db) => pageAndVersions(db, idOrPrefix)),
    facets: () => run(listFacets),
    remove: (idOrPrefix) => removePage(run, root, find(idOrPrefix).id),
    tag,
    pathOf: (page, file = ARCHIVE_FILE) => pathIn(root, page.dir, file),
    reindex: () => run((db) => reindexAll(db, root)),
    untilFree: () => index.untilFree(),
    close: () => index.close(),
  };
}
