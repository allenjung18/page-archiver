import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  ARCHIVE_FILE,
  capture,
  importHtml,
  META_FILE,
  normalizeTags,
  readSavedHeader,
  serializeMeta,
  writeCapture,
  type Archive,
  type CaptureOptions,
  type PageMeta,
} from "@page-archiver/core";
import type Database from "better-sqlite3";
import { indexEntry, openIndex, rebuildIndex, removeIndexed, setIndexedTags, type Index, type RebuildReport } from "./db.ts";
import { captureFolder, isCaptureDir, isLibrary, listCaptureFolders, readCaptureFolder, readMeta, type Skipped } from "./layout.ts";
import { findPage, listFacets, listPages, searchPages, type Facets, type Filters, type PageRecord, type SearchHit, type SearchOptions } from "./search.ts";
import { LATEST, previousVersion, urlKey, versionsOf, type VersionRef } from "./versions.ts";

export type SaveOptions = Omit<CaptureOptions, "outDir" | "outFile" | "versionOf">;

export interface ImportFileOptions {
  url?: string | undefined;
  tags?: readonly string[] | undefined;
}

export interface ImportHtmlOptions extends ImportFileOptions {
  savedAt?: Date | undefined;
  source?: string | undefined;
}

export class AlreadySavedError extends Error {
  readonly id: string;
  constructor(id: string, untagged?: unknown) {
    super(`already in the library as ${id}${untagged === undefined ? "" : `; tagging it failed: ${firstLine(untagged)}`}`, { cause: untagged });
    this.id = id;
  }
}

interface Carried {
  had: readonly string[];
  own: readonly string[];
  at?: string;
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

const writeFlushed = (path: string, text: string): void => writeFileSync(path, Buffer.from(text), { flush: true });

function writeAtomic(path: string, text: string): void {
  const temp = `${path}.tmp-${process.pid}`;
  try {
    writeFlushed(temp, text);
    renameSync(temp, path);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

const firstLine = (err: unknown): string => (err as Error).message.split("\n")[0]!;

function foldersOf(root: string, page: { id: string; dir: string }): string[] {
  const unreadable: Array<{ dir: string; err: unknown }> = [];
  const holdsPage = (dir: string): boolean => {
    try {
      return readMeta(root, dir).id === page.id;
    } catch (err) {
      unreadable.push({ dir, err });
      return false;
    }
  };
  const inPlace = isCaptureDir(page.dir) && statSync(join(root, page.dir), { throwIfNoEntry: false }) !== undefined;
  if (inPlace && holdsPage(page.dir)) return [page.dir];
  const found = listCaptureFolders(root).filter(holdsPage);
  const suspect = unreadable.find(({ dir }) => !found.length || dir === page.dir || dir.endsWith(`-${page.id}`));
  if (suspect) throw new Error(`${suspect.dir} cannot be checked (${firstLine(suspect.err)}): not deleted`, { cause: suspect.err });
  return found;
}

function listMarked(root: string, mark: "deleting" | "deleted"): Array<{ name: string; id: string }> {
  return readdirSync(root).flatMap((name) => {
    const [, found, id] = /^\.(deleting|deleted)-([0-9a-z]{12})-\d+$/.exec(name) ?? [];
    return id && found === mark ? [{ name, id }] : [];
  });
}

const eraseMarked = (root: string, name: string): void => rmSync(join(root, name), { recursive: true, force: true });

const listedDir = (db: Database.Database, id: string): string | null => {
  const row = db.prepare("SELECT dir FROM pages WHERE id = ?").get(id) as { dir: string } | undefined;
  return row && isCaptureDir(row.dir) ? row.dir : null;
};

function markUnlessListed(db: Database.Database, root: string, name: string, id: string): string | null {
  const marked = name.replace("deleting", "deleted");
  db.exec("BEGIN IMMEDIATE");
  try {
    if (listedDir(db, id)) return null;
    renameSync(join(root, name), join(root, marked));
    return marked;
  } finally {
    if (db.inTransaction) db.exec("ROLLBACK");
  }
}

function markDeleted(run: Index["run"], root: string, name: string, id: string): string | null {
  try {
    return run((db) => markUnlessListed(db, root, name, id));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`the page left the list, but its files are still in ${name} (${firstLine(err)}): pa reindex puts them back, or erases them if the page is saved again already`, { cause: err });
  }
}

function refuseIfTaken(root: string, dir: string): void {
  if (existsSync(join(root, dir))) throw new Error(`${dir} is in the way`);
}

function refuseIfAnother(root: string, name: string, id: string): void {
  let held: string;
  try {
    held = readMeta(root, name).id;
  } catch {
    return;
  }
  if (held !== id) throw new Error(`${name} holds page ${held}`);
}

function listAgain(db: Database.Database, root: string, name: string, id: string): void {
  if (listedDir(db, id)) return;
  refuseIfAnother(root, name, id);
  const entry = readCaptureFolder(root, name);
  if (listedTwin(db, root, entry.meta)) return renameSync(join(root, name), join(root, name.replace("deleting", "deleted")));
  const dir = captureFolder(entry.meta);
  refuseIfTaken(root, dir);
  indexEntry(db, { ...entry, dir });
}

function putBack(db: Database.Database, root: string, name: string, id: string): void {
  const dir = listedDir(db, id);
  if (!dir) return;
  refuseIfAnother(root, name, id);
  refuseIfTaken(root, dir);
  mkdirSync(dirname(join(root, dir)), { recursive: true });
  renameSync(join(root, name), join(root, dir));
}

function unlistMissing(db: Database.Database, root: string, id: string): void {
  const dir = listedDir(db, id);
  if (dir && !existsSync(join(root, dir))) removeIndexed(db, id);
}

function settleDeletes(db: Database.Database, root: string): Skipped[] {
  if (![...listMarked(root, "deleting"), ...listMarked(root, "deleted")].length) return [];
  const failed: Skipped[] = [];
  const attempt = (name: string, run: () => void) => {
    try {
      run();
    } catch (err) {
      failed.push({ dir: name, reason: `a delete that did not finish: ${firstLine(err)}` });
    }
  };
  const list = db.transaction(() => {
    for (const { name, id } of listMarked(root, "deleting")) attempt(name, () => listAgain(db, root, name, id));
  });
  const move = db.transaction(() => {
    for (const { name, id } of listMarked(root, "deleting")) attempt(name, () => putBack(db, root, name, id));
    const deleted = listMarked(root, "deleted");
    for (const { id } of deleted) unlistMissing(db, root, id);
    return deleted;
  });
  list.immediate();
  for (const { name } of move.immediate()) attempt(name, () => eraseMarked(root, name));
  return failed;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function holdsListed(root: string, row: { id: string; dir: string }): boolean {
  try {
    return isCaptureDir(row.dir) && readMeta(root, row.dir).id === row.id && existsSync(join(root, row.dir, ARCHIVE_FILE));
  } catch {
    return false;
  }
}

function listedTwin(db: Database.Database, root: string, meta: PageMeta): string | null {
  const rows = db.prepare("SELECT id, dir FROM pages WHERE url_key = ? AND sha256 = ? AND id <> ?").all(urlKey(meta.url), meta.sha256 ?? null, meta.id) as Array<{ id: string; dir: string }>;
  return rows.find((row) => holdsListed(root, row))?.id ?? null;
}

function heldMeta(root: string, page: { id: string; dir: string }): PageMeta {
  const advice = "pa reindex lists each page under the folder that holds it";
  if (!isCaptureDir(page.dir)) throw new Error(`not tagged: ${page.dir} is not a page's folder in this library; ${advice}`);
  const meta = readMeta(root, page.dir);
  if (meta.id !== page.id) throw new Error(`not tagged: ${page.dir} holds page ${meta.id}, not ${page.id}; ${advice}`);
  return meta;
}

function tagsNow(db: Database.Database, root: string, id: string): readonly string[] {
  const page = findPage(db, id);
  try {
    return heldMeta(root, page).tags;
  } catch {
    return page.tags;
  }
}

function carryOver(db: Database.Database, root: string, dir: string, meta: PageMeta, { had, own, at }: Carried): void {
  const prev = previousVersion(db, meta.url, meta.capturedAt, meta.id);
  const from = at ? previousVersion(db, meta.url, at, meta.id) : prev;
  const now = from ? tagsNow(db, root, from.id) : [];
  const mine = readMeta(root, dir).tags;
  const since = mine.filter((t) => !had.includes(t));
  const lost = normalizeTags([...had, ...own]).filter((t) => !mine.includes(t));
  meta.tags = normalizeTags([...now, ...since, ...own]).filter((t) => !lost.includes(t));
  if (prev) meta.versionOf = prev.id;
  else delete meta.versionOf;
  writeAtomic(join(root, dir, META_FILE), serializeMeta(meta));
}

function listSaved(db: Database.Database, root: string, dir: string, meta: PageMeta, carried?: Carried): string | null {
  const dropped = `.deleted-${meta.id}-${Date.now()}`;
  const entry = existsSync(join(root, dir, META_FILE)) ? readCaptureFolder(root, dir) : null;
  const list = db.transaction(() => {
    const twin = listedTwin(db, root, meta);
    if (!twin) {
      if (carried) carryOver(db, root, dir, meta, carried);
      indexEntry(db, entry ? { ...entry, meta: readMeta(root, dir) } : readCaptureFolder(root, dir));
      return null;
    }
    removeIndexed(db, meta.id);
    if (existsSync(join(root, dir))) renameSync(join(root, dir), join(root, dropped));
    return twin;
  });
  const twin = list.immediate();
  try {
    eraseMarked(root, dropped);
  } catch {
    return twin;
  }
  return twin;
}

function settleSave(db: Database.Database, root: string, name: string, id: string, pid: number): void {
  const dir = readFileSync(join(root, name), "utf8");
  const running = isRunning(pid);
  if (isCaptureDir(dir) && existsSync(join(root, dir, META_FILE))) {
    const meta = readMeta(root, dir);
    if (meta.id !== id) throw new Error(`${dir} holds page ${meta.id}`);
    listSaved(db, root, dir, meta);
  } else if (running) return;
  eraseMarked(root, name);
}

function listSaving(root: string): Array<{ name: string; id: string; pid: number }> {
  return readdirSync(root).flatMap((name) => {
    const [, id, pid] = /^\.saving-([0-9a-z]{12})-(\d+)$/.exec(name) ?? [];
    return id ? [{ name, id, pid: Number(pid) }] : [];
  });
}

function beingWritten(root: string): Set<string> {
  const running = listSaving(root).filter(({ pid }) => isRunning(pid));
  return new Set(
    running.flatMap(({ name }) => {
      try {
        return [readFileSync(join(root, name), "utf8")];
      } catch {
        return [];
      }
    }),
  );
}

function settleSaves(db: Database.Database, root: string): Skipped[] {
  return listSaving(root).flatMap(({ name, id, pid }) => {
    try {
      settleSave(db, root, name, id, pid);
      return [];
    } catch (err) {
      if (!existsSync(join(root, name)) || isRunning(pid)) return [];
      return [{ dir: name, reason: `a save that did not finish: ${firstLine(err)}` }];
    }
  });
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

function leftBehind(root: string, id: string): string[] {
  return listMarked(root, "deleting").flatMap(({ name, id: named }) => {
    let held: string;
    try {
      held = readMeta(root, name).id;
    } catch (err) {
      if (named !== id) return [];
      throw new Error(`${name} cannot be checked (${firstLine(err)}): not deleted`, { cause: err });
    }
    if (named !== id && held !== id) return [];
    if (named !== held) throw new Error(`${name} holds page ${held}: not deleted`);
    return [name];
  });
}

function unlistPage(db: Database.Database, root: string, id: string, onUndo: (dir: string) => void): { page: PageRecord; trash: string | null } {
  const trash = `.deleting-${id}-${Date.now()}`;
  let movedFrom: string | null = null;
  db.exec("BEGIN IMMEDIATE");
  try {
    const page = findPage(db, id);
    const holders = [...foldersOf(root, page), ...leftBehind(root, id)];
    if (holders.length > 1) throw new Error(`more than one folder holds page ${id} (${holders.join(", ")}): not deleted`);
    const [holder] = holders;
    if (holder) {
      renameSync(join(root, holder), join(root, trash));
      movedFrom = holder;
    }
    removeIndexed(db, id);
    db.exec("COMMIT");
    return { page, trash: movedFrom && trash };
  } catch (err) {
    try {
      if (movedFrom && existsSync(join(root, trash))) {
        renameSync(join(root, trash), join(root, movedFrom));
        onUndo(movedFrom);
      }
    } catch (undo) {
      throw new Error(`${firstLine(err)}; the files of ${id} are still in ${trash} (${firstLine(undo)}): pa reindex puts them back`, { cause: err });
    } finally {
      if (db.inTransaction) db.exec("ROLLBACK");
    }
    throw err;
  }
}

function listUndone(db: Database.Database, root: string, dir: string): void {
  try {
    indexEntry(db, readCaptureFolder(root, dir));
  } catch (err) {
    throw new Error(`not deleted: the files are back in ${dir}, but not indexed (${firstLine(err)}): pa reindex adds them`, { cause: err });
  }
}

function removePage(run: Index["run"], root: string, id: string): PageRecord {
  let undone: string | null = null;
  const { page, trash } = run((db) => {
    if (undone && existsSync(join(root, undone))) listUndone(db, root, undone);
    return unlistPage(db, root, id, (dir) => (undone = dir));
  });
  if (!trash) return page;
  const marked = markDeleted(run, root, trash, id);
  if (!marked) return run((db) => listedDir(db, id)) ? removePage(run, root, id) : page;
  try {
    eraseMarked(root, marked);
  } catch (err) {
    throw new Error(`${id} left the library, but its files are still in ${marked} (${firstLine(err)}): pa reindex erases them`, { cause: err });
  }
  return page;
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
    const drop = new Set(normalizeTags(remove));
    let saved = false;
    const change = (db: Database.Database): string => {
      const page = findPage(db, idOrPrefix);
      const meta = heldMeta(root, page);
      const tags = normalizeTags([...meta.tags, ...addTags]).filter((t) => !drop.has(t));
      writeAtomic(join(root, page.dir, META_FILE), serializeMeta({ ...meta, tags }));
      saved = true;
      setIndexedTags(db, page.id, tags);
      return page.id;
    };
    let id: string;
    try {
      id = run((db) => db.transaction(change).immediate(db));
    } catch (err) {
      if (!saved) throw err;
      throw new Error(`tags saved, but not indexed (${firstLine(err)}): pa reindex lists them`, { cause: err });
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

  async function store(archive: Archive, carried?: Carried): Promise<PageRecord> {
    const dir = captureFolder(archive.meta);
    const abs = join(root, dir);
    if (existsSync(abs)) throw new Error(`${dir} already exists in the library`);
    const mark = `.saving-${archive.meta.id}-${process.pid}`;
    writeFileSync(join(root, mark), dir, "utf8");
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
        throw new Error(`${firstLine(err)}; ${dir} still holds part of the page: ${firstLine(left)}`, { cause: err });
      } finally {
        eraseMarked(root, mark);
      }
      throw err;
    }
    archive.file = archive.files.archive;
    let twin: string | null;
    try {
      twin = run((db) => listSaved(db, root, dir, archive.meta, carried));
    } catch (err) {
      if (!existsSync(abs)) {
        eraseMarked(root, mark);
        throw new Error(`not saved: ${dir} is gone, as another process deleted it or the page is in the library already (${firstLine(err)})`, { cause: err });
      }
      throw new Error(`saved to ${dir}, but not indexed (${firstLine(err)}): pa reindex adds it`, { cause: err });
    }
    eraseMarked(root, mark);
    if (twin) refuseSaved(twin, carried ? carried.own : archive.meta.tags);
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
    const own = opts.tags ?? [];
    const archive = importHtml(html, { url: opts.url, savedAt, tags: [...had, ...own], source: opts.source, ...(prev ? { versionOf: prev.id } : {}) });
    const twin = run((db) => listedTwin(db, root, archive.meta));
    if (twin) refuseSaved(twin, own);
    return { archive, page: await store(archive, { had, own }) };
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
      const own = opts.tags ?? [];
      const archive = await (options.capture ?? capture)(url, { ...opts, extras, tags: [...had, ...own], ...(prev ? { versionOf: prev.id } : {}) });
      return { archive, page: await store(archive, { had, own, at: LATEST }) };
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
        const writing = beingWritten(root);
        const skipped = rebuildIndex(db, root).skipped.filter(({ dir }) => !writing.has(dir));
        const saves = settleSaves(db, root);
        const indexed = db.prepare("SELECT count(*) FROM pages").pluck().get() as number;
        return { indexed, skipped: [...deletes, ...saves, ...skipped] };
      }),
    close: () => index.close(),
  };
}
