import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ARCHIVE_FILE, capture, importHtml, normalizeTags, printable, readSavedHeader, writeCapture, type Archive, type CaptureOptions } from "@page-archiver/core";
import type Database from "better-sqlite3";
import { openIndex, rebuildIndex, type Index, type RebuildReport } from "./db.ts";
import { emptyLog, withoutWaiting } from "./erase.ts";
import { keepWhole, listedTwin, removePage, settleDeletes } from "./deletes.ts";
import { AlreadySavedError, CopyLeftError, firstLine, isBusy, LibraryError, REINDEX_AGAIN, REPAIR, withTagsOf } from "./errors.ts";
import { captureFolder, isLibrary, pathIn, type Skipped } from "./layout.ts";
import { isNamed, markTold, tellLeftOut, UNREACHED, whyNoLibrary } from "./left-out.ts";
import { whyAway, whyNoRoot, whyUnreached } from "./linked-folders.ts";
import { markName } from "./mark-names.ts";
import { beingWritten, eraseMarked, eraseMarkQuietly, whileUnderWay, writeCarried, writeFlushed, type Carried } from "./marks.ts";
import { endSave, listSaved, settleSaves } from "./saves.ts";
import { openPathIn } from "./open-path.ts";
import { findPage, listFacets, listPages, searchPages, type Facets, type Filters, type PageRecord, type SearchHit, type SearchOptions } from "./search.ts";
import { IndexVersionError, reading, whyAndWhat } from "./shape.ts";
import { changeTags, settleTags, whyUntagged } from "./tags.ts";
import { LATEST, previousVersion, versionsOf, type VersionRef } from "./versions.ts";

export { AlreadySavedError, isBusy, type LibraryErrorKind } from "./errors.ts";

export type SaveOptions = Omit<CaptureOptions, "outDir" | "outFile" | "checkOutFile" | "versionOf">;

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
  openPath(page: PageRecord, file?: string): string;
  reindex(): RebuildReport;
  inTurn<T>(write: () => T): Promise<T>;
  close(): void;
}

type Tell = (left: string) => void;

function skipAdvice(root: string, { dir, usedBy }: Skipped): string {
  if (!usedBy) return `${REPAIR}, ${REINDEX_AGAIN}`;
  return existsSync(join(root, usedBy)) ? `${keepWhole(root, dir, usedBy)}, ${REINDEX_AGAIN}` : "that folder is gone now: run pa reindex again";
}

function isGoneOrListed(db: Database.Database, root: string, { dir, usedBy }: Skipped): boolean {
  if (!existsSync(join(root, dir))) return true;
  return usedBy === undefined && reading(db, () => db.prepare("SELECT 1 FROM pages WHERE dir = ?").get(dir)) !== undefined;
}

function settleAll(db: Database.Database, root: string): void {
  settleDeletes(db, root);
  settleSaves(db, root);
  settleTags(db, root);
  emptyLog(db);
}

type Began = Pick<Carried, "had" | "from" | "fromDir" | "fromAt">;

function beginFrom(db: Database.Database, url: string, at: string): Began {
  const read = db.transaction(() => {
    const prev = previousVersion(db, url, at);
    if (!prev) return { from: null, fromDir: undefined, fromAt: undefined, had: [] };
    const { dir, tags } = findPage(db, prev.id);
    return { from: prev.id, fromDir: dir, fromAt: prev.capturedAt, had: tags };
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

function stillSkipped(db: Database.Database, root: string, skipped: readonly Skipped[]): Skipped[] {
  const writing = beingWritten(root);
  return skipped.filter((found) => !writing.has(found.dir) && !isGoneOrListed(db, root, found));
}

function reindexAll(db: Database.Database, root: string): RebuildReport {
  const deletes = settleDeletes(db, root);
  const built = rebuildIndex(db, root);
  const saves = settleSaves(db, root);
  const tags = settleTags(db, root);
  const skipped = stillSkipped(db, root, built.skipped).map((found) => ({ dir: found.dir, reason: `${found.reason.split("\n")[0]}; ${skipAdvice(root, found)}` }));
  const unreached = built.unreached.map((dir) => ({ dir, reason: UNREACHED }));
  const indexed = reading(db, () => db.prepare("SELECT count(*) FROM pages").pluck().get()) as number;
  markTold(db, built.version);
  emptyLog(db);
  return { indexed, skipped: [...deletes, ...saves, ...tags, ...unreached, ...skipped] };
}

function settleOpened(db: Database.Database, root: string): void {
  settleUnlessBusy(db, root);
  tellLeftOut(db, root);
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

function undoWrite(root: string, dir: string, mark: string, isOurs: boolean, err: unknown): unknown {
  const unsaved = () => {
    const away = whyUnreached(root, dir);
    return away && `not saved: ${away}, then save the page again`;
  };
  try {
    if (isOurs) eraseMarked(root, dir);
  } catch (left) {
    const away = unsaved();
    return new LibraryError("save-unerased", `${away ?? firstLine(err)}; ${dir} still holds part of the page: ${firstLine(left)}`, { cause: err, isAway: away !== null });
  } finally {
    eraseMarkQuietly(root, mark);
  }
  const why = unsaved();
  if (!why) return err;
  return isOurs ? new LibraryError("save-unerased", `${why}; ${dir} may still hold part of it: delete that folder once it can be reached`, { cause: err, isAway: true }) : new LibraryError("save-unreached", why, { cause: err });
}

function whyUnlisted(root: string, dir: string, mark: string, err: unknown): LibraryError {
  const isCopy = err instanceof CopyLeftError || (err instanceof LibraryError && err.cause instanceof CopyLeftError);
  const isThere = existsSync(join(root, dir));
  const away = isCopy ? null : whyAway(root, dir);
  if (away && existsSync(root) && !isNamed(join(root, mark))) {
    return new LibraryError("save-gone", `${dir} was settled by another process, which listed the page, deleted it, or found it in the library already; ${away}, then look in the list`, { cause: err, isAway: true });
  }
  const next = err instanceof IndexVersionError ? `; ${err.message}` : ", then run pa reindex, which adds it unless it is a copy that is not needed";
  if (away) return new LibraryError("saved-unlisted", `saved to ${dir}, but not indexed: ${away}${next}`, { cause: err, isAway: true });
  if (isThere || existsSync(join(root, dir))) return new LibraryError("saved-unlisted", `saved to ${dir}, but not indexed${whyAndWhat(err, "pa reindex adds it")}`, { cause: err });
  eraseMarkQuietly(root, mark);
  if (isCopy) return err;
  return new LibraryError("save-gone", `not saved: ${dir} is gone, as another process deleted it or the page is in the library already (${firstLine(err)})`, { cause: err });
}

export function openLibrary(root: string, options: LibraryOptions = {}): Library {
  if (options.mustExist && !isLibrary(root)) throw new Error(whyNoRoot(root) ?? whyNoLibrary(root));
  mkdirSync(root, { recursive: true });
  if (!statSync(root).isDirectory()) throw new Error(`not a directory: ${root}`);
  const index = openIndex(root, options.busyTimeoutMs);
  if (options.settleOnOpen !== false) settleOpened(index.db, root);
  let settled = index.db;
  const run: Index["run"] = (use) =>
    index.run((db) => {
      if (db !== settled) {
        settled = db;
        settleOpened(db, root);
      }
      return use(db);
    });
  const settlePending = () => run((db) => settleUnlessBusy(db, root));
  const find = (idOrPrefix: string) => run((db) => findPage(db, idOrPrefix));

  const tag = (idOrPrefix: string, add: readonly string[], remove: readonly string[] = []): PageRecord => changeTags(run, root, idOrPrefix, add, remove);

  function refusal(twin: string, tags: readonly string[]): AlreadySavedError {
    try {
      if (normalizeTags(tags).length) tag(twin, tags);
      return new AlreadySavedError(twin);
    } catch (err) {
      return new AlreadySavedError(twin, whyUntagged(run, root, twin, tags, err));
    }
  }

  const twinOf = (meta: Archive["meta"]) => run((db) => listedTwin(db, root, meta));

  async function refuseIfStillListed(meta: Archive["meta"], tags: readonly string[]): Promise<void> {
    const refused = await index
      .inTurn(() => {
        const still = twinOf(meta);
        return still && refusal(still, tags);
      })
      .catch((err: unknown) => {
        if (!isBusy(err)) throw err;
        const still = run((db) => withoutWaiting(db, () => listedTwin(db, root, meta)));
        return still && new AlreadySavedError(still, tags.length ? whyUntagged(run, root, still, tags, err) : undefined);
      });
    if (refused) throw refused;
  }

  async function store(archive: Archive, carried?: Omit<Carried, "lost">, tell: Tell = (left) => void (archive.warnings = [...archive.warnings, left])): Promise<PageRecord> {
    const dir = captureFolder(archive.meta);
    if (existsSync(join(root, dir))) throw new Error(`${dir} already exists in the library`);
    const mark = markName("saving", archive.meta.id, process.pid);
    return whileUnderWay(mark, () => storeMarked(archive, dir, mark, tell, carried));
  }

  async function storeMarked(archive: Archive, dir: string, mark: string, tell: Tell, carried?: Omit<Carried, "lost">): Promise<PageRecord> {
    const abs = join(root, dir);
    if (carried) writeCarried(root, mark, { ...carried, lost: [] });
    writeFlushed(join(root, mark), dir);
    let ours = false;
    try {
      mkdirSync(dirname(abs), { recursive: true });
      mkdirSync(abs);
      ours = true;
      archive.files = await writeCapture(abs, archive);
    } catch (err) {
      throw undoWrite(root, dir, mark, ours, err);
    }
    archive.file = archive.files.archive;
    const own = carried ? carried.own : archive.meta.tags;
    let listed: PageRecord | AlreadySavedError;
    try {
      listed = await index.inTurn(() => {
        try {
          const found = run((db) => listSaved(db, root, dir, archive.meta, mark, "here"));
          return found.twin === null ? found.page : refusal(found.twin, found.tagged ? [] : own);
        } catch (err) {
          throw err instanceof CopyLeftError && !err.isTagged ? withTagsOf(err, refusal(err.twin, own)) : err;
        }
      });
    } catch (err) {
      throw whyUnlisted(root, dir, mark, err);
    }
    try {
      endSave(index.db, root, dir, mark);
    } catch (err) {
      if (!(listed instanceof AlreadySavedError)) tell(`the page is saved and in the list, but ${firstLine(err)}: once that is put right, pa reindex erases what is left (stop pa serve first, if it runs)`);
    }
    if (listed instanceof AlreadySavedError) throw listed;
    return listed;
  }

  const add = (archive: Archive): Promise<PageRecord> => store(archive);

  async function importText(html: string, opts: ImportHtmlOptions & { sourceSha256?: string } = {}, tell?: Tell): Promise<{ archive: Archive; page: PageRecord }> {
    settlePending();
    const header = readSavedHeader(html);
    const url = opts.url ?? header?.url ?? undefined;
    const savedAt = header?.savedAt ?? opts.savedAt ?? new Date();
    const began: Began = url ? run((db) => beginFrom(db, url, savedAt.toISOString())) : { had: [], from: null, fromDir: undefined, fromAt: undefined };
    const { had, from } = began;
    const own = normalizeTags(opts.tags ?? []);
    const archive = importHtml(html, { url: opts.url, savedAt, tags: [...had, ...own], source: opts.source, sourceSha256: opts.sourceSha256, ...(from ? { versionOf: from } : {}) });
    if (twinOf(archive.meta)) {
      await refuseIfStillListed(archive.meta, own);
      return importText(html, opts, tell);
    }
    return { archive, page: await store(archive, { ...began, own, fromLatest: false }, tell) };
  }

  return {
    root,
    get db() {
      return index.db;
    },
    add,
    async save(url, opts = {}) {
      settlePending();
      const began = run((db) => beginFrom(db, url, LATEST));
      const { had, from } = began;
      const extras = { reader: true, mhtml: true, png: true, pdf: true, ...opts.extras };
      const own = normalizeTags(opts.tags ?? []);
      const archive = await (options.capture ?? capture)(url, { ...opts, extras, tags: [...had, ...own], ...(from ? { versionOf: from } : {}) });
      return { archive, page: await store(archive, { ...began, own, fromLatest: true }) };
    },
    async importFile(file, opts = {}) {
      const { html, ...source } = readSource(file);
      return (await importText(html, { ...opts, ...source }, (left) => console.warn(`warning: ${printable(basename(file))}: ${left}`))).page;
    },
    importHtml: (html, opts) => importText(html, opts),
    list: (filters) => run((db) => listPages(db, filters)),
    search: (query, opts) => run((db) => searchPages(db, query, opts)),
    get: find,
    versions: (url) => run((db) => versionsOf(db, url)),
    withVersions: (idOrPrefix) => run((db) => pageAndVersions(db, idOrPrefix)),
    facets: () => run(listFacets),
    remove: (idOrPrefix) => removePage(run, root, find(idOrPrefix).id),
    tag,
    pathOf: (page, file = ARCHIVE_FILE) => pathIn(root, page.dir, file),
    openPath: (page, file = ARCHIVE_FILE) => openPathIn(root, page, file),
    reindex: () => run((db) => reindexAll(db, root)),
    inTurn: (write) => index.inTurn(write),
    close: () => index.close(),
  };
}
