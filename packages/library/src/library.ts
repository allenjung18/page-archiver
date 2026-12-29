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

export type LibraryErrorKind =
  | "saved-unlisted"
  | "save-gone"
  | "save-unerased"
  | "tags-unlisted"
  | "tag-refused"
  | "tag-unreadable"
  | "delete-unreadable"
  | "delete-saving"
  | "delete-many"
  | "delete-mislabelled"
  | "delete-undone"
  | "delete-unfinished"
  | "delete-unerased";

export class LibraryError extends Error {
  readonly kind: LibraryErrorKind;
  constructor(kind: LibraryErrorKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.kind = kind;
  }
}

interface Carried {
  had: readonly string[];
  own: readonly string[];
  lost: readonly string[];
  from: string | null;
  fromLatest: boolean;
}

type Saver = "here" | "running" | "gone";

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

const DELETE_AGAIN = "then delete the page again";
const REINDEX_AGAIN = "then run pa reindex again";
const MOVE_OUT = "move it out of the library";
const REPAIR = `repair it or ${MOVE_OUT}`;

const uncheckable = (dir: string, err: unknown): string => `${dir} cannot be checked (${firstLine(err)})`;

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
  const writing = beingWritten(root);
  const found = listCaptureFolders(root).filter(holdsPage);
  const suspect = unreadable.find(({ dir }) => !found.length || dir === page.dir || dir.endsWith(`-${page.id}`));
  if (suspect && [writing, beingWritten(root)].some((dirs) => dirs.has(suspect.dir))) {
    throw new LibraryError("delete-saving", `${suspect.dir} is still being saved: not deleted; delete the page again when that save ends; if no save is running, ${REPAIR}, ${DELETE_AGAIN}`, { cause: suspect.err });
  }
  if (suspect) throw new LibraryError("delete-unreadable", `${uncheckable(suspect.dir, suspect.err)}: not deleted; ${REPAIR}, ${DELETE_AGAIN}`, { cause: suspect.err });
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
    throw new LibraryError("delete-unfinished", `the page left the list, but its files are still in ${name} (${firstLine(err)}): pa reindex puts them back, or erases them if the page is saved again already`, { cause: err });
  }
}

function freePlace(root: string, home: string): string {
  let place = home;
  for (let n = 2; existsSync(join(root, place)); n++) place = `${dirname(home)}/moved-${n}-${basename(home)}`;
  return place;
}

function moveHome(db: Database.Database, root: string, name: string, meta: PageMeta): string {
  const home = captureFolder(meta);
  const others = [listedDir(db, meta.id), home].filter((dir) => dir !== null && dir !== name) as string[];
  if (others.some((dir) => holdsListed(root, { id: meta.id, dir }))) return MOVE_OUT;
  const place = freePlace(root, home);
  const month = dirname(place);
  return existsSync(join(root, month)) ? `move it to ${place}` : `make the folder ${month} and move it to ${place}`;
}

const hasArchive = (root: string, dir: string): boolean => existsSync(join(root, dir, ARCHIVE_FILE));

const keepWhole = (root: string, dir: string, other: string): string => (hasArchive(root, dir) && !hasArchive(root, other) ? `move ${other} out of the library` : MOVE_OUT);

function skipAdvice(root: string, { dir, usedBy }: Skipped): string {
  if (!usedBy) return `${REPAIR}, ${REINDEX_AGAIN}`;
  return existsSync(join(root, usedBy)) ? `${keepWhole(root, dir, usedBy)}, ${REINDEX_AGAIN}` : "that folder is gone now: run pa reindex again";
}

function metaOrNull(root: string, dir: string): PageMeta | null {
  try {
    return readMeta(root, dir);
  } catch {
    return null;
  }
}

function refuseIfTaken(db: Database.Database, root: string, dir: string, name: string, id: string): void {
  if (!existsSync(join(root, dir))) return;
  const meta = metaOrNull(root, dir);
  const advice = meta && meta.id !== id ? moveHome(db, root, dir, meta) : keepWhole(root, dir, name);
  throw new Error(`${dir} is in the way; ${advice}, ${REINDEX_AGAIN}`);
}

function refuseIfAnother(db: Database.Database, root: string, name: string, id: string, meta = metaOrNull(root, name)): void {
  if (meta && meta.id !== id) throw new Error(`${name} holds page ${meta.id}; ${moveHome(db, root, name, meta)}, ${REINDEX_AGAIN}`);
}

function readToSettle<T>(dir: string, read: () => T): T {
  try {
    return read();
  } catch (err) {
    throw new Error(`${uncheckable(dir, err)}; ${REPAIR}, ${REINDEX_AGAIN}`, { cause: err });
  }
}

function listAgain(db: Database.Database, root: string, name: string, id: string): void {
  if (listedDir(db, id)) return;
  refuseIfAnother(db, root, name, id);
  const entry = readToSettle(name, () => readCaptureFolder(root, name));
  if (listedTwin(db, root, entry.meta)) return renameSync(join(root, name), join(root, name.replace("deleting", "deleted")));
  const dir = captureFolder(entry.meta);
  refuseIfTaken(db, root, dir, name, id);
  indexEntry(db, { ...entry, dir });
}

function putBack(db: Database.Database, root: string, name: string, id: string): void {
  const dir = listedDir(db, id);
  if (!dir) return;
  refuseIfAnother(db, root, name, id);
  refuseIfTaken(db, root, dir, name, id);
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
  if (!isCaptureDir(page.dir)) throw new LibraryError("tag-refused", `not tagged: ${page.dir} is not a page's folder in this library; ${advice}`);
  let meta: PageMeta;
  try {
    meta = readMeta(root, page.dir);
  } catch (err) {
    throw new LibraryError("tag-unreadable", (err as Error).message, { cause: new Error(`${page.dir} cannot be read`, { cause: err }) });
  }
  if (meta.id !== page.id) throw new LibraryError("tag-refused", `not tagged: ${page.dir} holds page ${meta.id}, not ${page.id}; ${advice}`);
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

const isTagList = (value: unknown): value is string[] => Array.isArray(value) && value.every((t) => typeof t === "string");

const writeCarried = (root: string, mark: string, carried: Carried): void => writeAtomic(join(root, `${mark}.json`), JSON.stringify(carried));

function readCarried(root: string, mark: string): Carried | null {
  try {
    const { had, own, lost, from, fromLatest } = JSON.parse(readFileSync(join(root, `${mark}.json`), "utf8")) as Record<string, unknown>;
    return isTagList(had) && isTagList(own) && isTagList(lost) ? { had, own, lost, from: typeof from === "string" ? from : null, fromLatest: fromLatest === true } : null;
  } catch {
    return null;
  }
}

function eraseMark(root: string, mark: string): void {
  eraseMarked(root, `${mark}.json`);
  eraseMarked(root, mark);
}

const folderEnding = (root: string, id: string): string | null => listCaptureFolders(root).find((found) => found.endsWith(`-${id}`)) ?? null;

function changesSince(meta: PageMeta, { had, own, lost }: Carried): { own: string[]; lost: string[] } {
  const gone = [...had, ...own, ...lost].filter((t) => !meta.tags.includes(t));
  const since = meta.tags.filter((t) => !had.includes(t));
  return { own: [...since, ...own].filter((t) => !gone.includes(t)), lost: gone };
}

function carryOver(db: Database.Database, root: string, dir: string, mark: string, saver: Saver): void {
  const carried = readCarried(root, mark);
  if (!carried) return;
  const { from, fromLatest } = carried;
  const began = db.prepare("SELECT id, captured_at AS capturedAt FROM pages WHERE id = ?").get(from) as Omit<VersionRef, "version"> | undefined;
  if (from && !began && folderEnding(root, from)) return;
  const meta = readMeta(root, dir);
  const prev = previousVersion(db, meta.url, meta.capturedAt, meta.id, meta.id);
  const near = began?.capturedAt === meta.capturedAt ? began : saver === "here" ? previousVersion(db, meta.url, meta.capturedAt, meta.id) : prev;
  const latest = fromLatest && saver !== "gone" ? previousVersion(db, meta.url, LATEST, meta.id) : null;
  const source = latest ?? (began && began.capturedAt > meta.capturedAt ? began : near);
  const now = source ? tagsNow(db, root, source.id) : [];
  const { own, lost } = changesSince(meta, carried);
  const tags = normalizeTags([...now, ...own]).filter((t) => !lost.includes(t));
  if (prev) meta.versionOf = prev.id;
  else delete meta.versionOf;
  writeAtomic(join(root, dir, META_FILE), serializeMeta({ ...meta, tags }));
  writeCarried(root, mark, { had: tags, own, lost, from, fromLatest });
}

function writeTags(root: string, page: { id: string; dir: string }, add: readonly string[], drop: readonly string[] = []): string[] {
  const meta = heldMeta(root, page);
  const tags = normalizeTags([...meta.tags, ...add]).filter((t) => !drop.includes(t));
  writeAtomic(join(root, page.dir, META_FILE), serializeMeta({ ...meta, tags }));
  return tags;
}

function listSaved(db: Database.Database, root: string, dir: string, meta: PageMeta, mark: string, saver: Saver): string | null {
  const dropped = `.deleted-${meta.id}-${Date.now()}`;
  const entry = existsSync(join(root, dir, META_FILE)) ? readCaptureFolder(root, dir) : null;
  let passedOn = false;
  const list = db.transaction(() => {
    passedOn = false;
    const twin = listedTwin(db, root, meta);
    if (!twin) {
      carryOver(db, root, dir, mark, saver);
      const listed = entry ? { ...entry, meta: readMeta(root, dir) } : readCaptureFolder(root, dir);
      indexEntry(db, listed);
      meta.tags = listed.meta.tags;
      if (listed.meta.versionOf) meta.versionOf = listed.meta.versionOf;
      else delete meta.versionOf;
      return null;
    }
    const carried = saver !== "here" && existsSync(join(root, dir, META_FILE)) ? readCarried(root, mark) : null;
    if (carried) {
      const own = normalizeTags(changesSince(readMeta(root, dir), carried).own);
      const page = findPage(db, twin);
      if (own.some((t) => !page.tags.includes(t))) {
        setIndexedTags(db, twin, writeTags(root, page, own));
        passedOn = true;
        return null;
      }
    }
    removeIndexed(db, meta.id);
    if (existsSync(join(root, dir))) renameSync(join(root, dir), join(root, dropped));
    return twin;
  });
  let twin = list.immediate();
  while (passedOn) twin = list.immediate();
  try {
    eraseMarked(root, dropped);
  } catch {
    return twin;
  }
  return twin;
}

function markedFolder(root: string, name: string, id: string): string | null {
  const dir = readFileSync(join(root, name), "utf8");
  const named = isCaptureDir(dir) ? dir : null;
  if (named && existsSync(join(root, named))) return named;
  return folderEnding(root, id) ?? named;
}

function settleSave(db: Database.Database, root: string, name: string, id: string, pid: number): void {
  const dir = markedFolder(root, name, id);
  const running = isRunning(pid);
  if (dir && existsSync(join(root, dir, META_FILE))) {
    const meta = readToSettle(dir, () => readMeta(root, dir));
    refuseIfAnother(db, root, dir, id, meta);
    readToSettle(dir, () => readCaptureFolder(root, dir));
    listSaved(db, root, dir, meta, name, running ? "running" : "gone");
  } else if (running) return;
  eraseMark(root, name);
}

interface Mark {
  file: string;
  name: string;
  id: string;
  pid: number;
}

function listSaving(root: string, form = /^(\.saving-([0-9a-z]{12})-(\d+))$/): Mark[] {
  return readdirSync(root).flatMap((file) => {
    const [, name, id, pid] = form.exec(file) ?? [];
    return name && id ? [{ file, name, id, pid: Number(pid) }] : [];
  });
}

function beingWritten(root: string): Set<string | null> {
  const running = listSaving(root).filter(({ pid }) => isRunning(pid));
  return new Set(
    running.flatMap(({ name, id }) => {
      try {
        return [markedFolder(root, name, id)];
      } catch {
        return [];
      }
    }),
  );
}

function isGoneOrListed(db: Database.Database, root: string, { dir, usedBy }: Skipped): boolean {
  if (!existsSync(join(root, dir))) return true;
  return usedBy === undefined && db.prepare("SELECT 1 FROM pages WHERE dir = ?").get(dir) !== undefined;
}

function oldestFirst(root: string, marks: Mark[]): Mark[] {
  const capturedAt = ({ name, id }: Mark): string => {
    try {
      return readMeta(root, markedFolder(root, name, id)!).capturedAt;
    } catch {
      return "";
    }
  };
  const keyed = marks.map((mark) => ({ mark, key: `${capturedAt(mark)} ${mark.id}` }));
  return keyed.sort((a, b) => (a.key < b.key ? -1 : 1)).map(({ mark }) => mark);
}

function eraseOrphans(root: string): void {
  for (const { file, name, pid } of listSaving(root, /^(\.saving-([0-9a-z]{12})-(\d+))\.json(?:\.tmp-\d+)?$/)) {
    const writer = Number(file.split(".tmp-")[1] ?? pid);
    if (!existsSync(join(root, name)) && !isRunning(pid) && !isRunning(writer)) eraseMarked(root, file);
  }
}

function settleSaves(db: Database.Database, root: string): Skipped[] {
  let busy: unknown = null;
  eraseOrphans(root);
  return oldestFirst(root, listSaving(root)).flatMap(({ name, id, pid }) => {
    try {
      if (busy) throw busy;
      settleSave(db, root, name, id, pid);
      return [];
    } catch (err) {
      if ((err as { code?: string }).code?.startsWith("SQLITE_BUSY")) busy = err;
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

function leftBehind(db: Database.Database, root: string, id: string): string[] {
  return listMarked(root, "deleting").flatMap(({ name, id: named }) => {
    let meta: PageMeta;
    try {
      meta = readMeta(root, name);
    } catch (err) {
      if (named !== id) return [];
      throw new LibraryError("delete-unreadable", `${uncheckable(name, err)}: not deleted; ${REPAIR}, ${DELETE_AGAIN}`, { cause: err });
    }
    if (named !== id && meta.id !== id) return [];
    if (named !== meta.id) throw new LibraryError("delete-mislabelled", `${name} holds page ${meta.id}: not deleted; ${moveHome(db, root, name, meta)}, delete the page again, then run pa reindex`);
    return [name];
  });
}

function unlistPage(db: Database.Database, root: string, id: string, onUndo: (dir: string) => void): { page: PageRecord; trash: string | null } {
  const trash = `.deleting-${id}-${Date.now()}`;
  let movedFrom: string | null = null;
  db.exec("BEGIN IMMEDIATE");
  try {
    const page = findPage(db, id);
    const holders = [...foldersOf(root, page), ...leftBehind(db, root, id)];
    if (holders.length > 1) throw new LibraryError("delete-many", `more than one folder holds page ${id} (${holders.join(", ")}): not deleted; move all but one out of the library, ${DELETE_AGAIN}`);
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
      throw new LibraryError("delete-undone", `${firstLine(err)}; the files of ${id} are still in ${trash} (${firstLine(undo)}): pa reindex puts them back`, { cause: err });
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
    throw new LibraryError("delete-undone", `not deleted: the files are back in ${dir}, but not indexed (${firstLine(err)}): pa reindex adds them`, { cause: err });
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
    throw new LibraryError("delete-unerased", `${id} left the library, but its files are still in ${marked} (${firstLine(err)}): pa reindex erases them`, { cause: err });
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
    const mark = `.saving-${archive.meta.id}-${process.pid}`;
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
    let twin: string | null;
    try {
      twin = run((db) => listSaved(db, root, dir, archive.meta, mark, "here"));
    } catch (err) {
      if (!existsSync(abs)) {
        eraseMark(root, mark);
        throw new LibraryError("save-gone", `not saved: ${dir} is gone, as another process deleted it or the page is in the library already (${firstLine(err)})`, { cause: err });
      }
      throw new LibraryError("saved-unlisted", `saved to ${dir}, but not indexed (${firstLine(err)}): pa reindex adds it`, { cause: err });
    }
    eraseMark(root, mark);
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
