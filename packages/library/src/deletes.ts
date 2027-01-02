import { existsSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ARCHIVE_FILE, META_FILE, MHTML_FILE, PDF_FILE, PNG_FILE, READER_FILE, type PageMeta } from "@page-archiver/core";
import type Database from "better-sqlite3";
import { indexEntry, removeIndexed, setIndexedTags, type Index } from "./db.ts";
import { clearOnce, emptyLog, warnNotCleared } from "./erase.ts";
import { causeOf, DELETE_AGAIN, firstLine, isBusy, LibraryError, MOVE_OUT, readToSettle, REINDEX_AGAIN, REPAIR, uncheckable } from "./errors.ts";
import { isIndexFault } from "./index-file.ts";
import { captureFolder, isCaptureDir, listCaptureFolders, readCaptureFolder, readListableMeta, readMeta, type Skipped } from "./layout.ts";
import { unreachedFolders } from "./left-out.ts";
import { isReached, moveAside, moveBack, refuseIfAnyUnreached, refuseIfUnreached, whileLooking } from "./linked-folders.ts";
import { deletedName, isTempName, markName } from "./mark-names.ts";
import { beingWritten, eraseMarked, listMarked, writeFlushed } from "./marks.ts";
import { findPage, type PageRecord } from "./search.ts";
import { reading, whyAndWhat } from "./shape.ts";
import { heldMeta, writeTags } from "./tags.ts";
import { urlKey } from "./versions.ts";

function foldersOf(root: string, page: { id: string; dir: string }): { found: string[]; unreached: string[] } {
  const unreadable: Array<{ dir: string; err: unknown }> = [];
  const holdsPage = (dir: string): boolean => {
    try {
      return readMeta(root, dir).id === page.id;
    } catch (err) {
      unreadable.push({ dir, err });
      return false;
    }
  };
  if (isCaptureDir(page.dir)) refuseIfUnreached(root, page.dir);
  const inPlace = isCaptureDir(page.dir) && existsSync(join(root, page.dir));
  if (inPlace && holdsPage(page.dir)) return { found: [page.dir], unreached: [] };
  const writing = beingWritten(root);
  const unreached = whileLooking(root, () => unreachedFolders(root));
  const found = whileLooking(root, () => listCaptureFolders(root)).filter(holdsPage);
  const suspect = unreadable.find(({ dir }) => !found.length || dir === page.dir || dir.endsWith(`-${page.id}`));
  if (suspect && [writing, beingWritten(root)].some((dirs) => dirs.has(suspect.dir))) {
    throw new LibraryError("delete-saving", `${suspect.dir} is still being saved: not deleted; delete the page again when that save ends; if no save is running, ${REPAIR}, ${DELETE_AGAIN}`, { cause: suspect.err });
  }
  if (suspect) throw new LibraryError("delete-unreadable", `${uncheckable(suspect.dir, suspect.err)}: not deleted; ${REPAIR}, ${DELETE_AGAIN}`, { cause: suspect.err });
  return { found, unreached };
}

const IF_BACK = "; if the page is in the list again after that, delete it again";

const listedDir = (db: Database.Database, id: string): string | null => {
  const row = reading(db, () => db.prepare("SELECT dir FROM pages WHERE id = ?").get(id)) as { dir: string } | undefined;
  return row && isCaptureDir(row.dir) ? row.dir : null;
};

function markUnlessListed(db: Database.Database, root: string, name: string, id: string): string | null {
  const marked = deletedName(name);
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
    throw new LibraryError("delete-unfinished", `the page left the list, but its files are still in ${name}${whyAndWhat(err, "pa reindex puts them back, or erases them if the page is saved again already", IF_BACK)}`, { cause: err });
  }
}

function isListedAgain(run: Index["run"], id: string): boolean {
  try {
    return run((db) => listedDir(db, id)) !== null;
  } catch (err) {
    throw new LibraryError("delete-unfinished", `the page left the list, but another process moved its files meanwhile, and the list cannot be read to see if it is back${whyAndWhat(err, "run pa reindex, and if the page is in the list again, delete it again", IF_BACK)}`, { cause: err });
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

const SIZE_OF = new Map<string, keyof PageMeta["bytes"]>([
  [ARCHIVE_FILE, "archive"],
  [READER_FILE, "reader"],
  [MHTML_FILE, "mhtml"],
  [PNG_FILE, "png"],
  [PDF_FILE, "pdf"],
]);

function holdsFile(root: string, dir: string, name: string, bytes: Partial<PageMeta["bytes"]> | undefined): boolean {
  const file = statSync(join(root, dir, name), { throwIfNoEntry: false });
  if (!file?.isFile()) return false;
  const kind = SIZE_OF.get(name);
  return kind === undefined || (file.size > 0 && file.size === (bytes?.[kind] ?? file.size));
}

function hasArchive(root: string, dir: string): boolean {
  try {
    return holdsFile(root, dir, ARCHIVE_FILE, metaOrNull(root, dir)?.bytes);
  } catch {
    return false;
  }
}

export const keepWhole = (root: string, dir: string, other: string): string => (hasArchive(root, dir) && !hasArchive(root, other) ? `move ${other} out of the library` : MOVE_OUT);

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

export function refuseIfAnother(db: Database.Database, root: string, name: string, id: string, meta = metaOrNull(root, name)): void {
  if (meta && meta.id !== id) throw new Error(`${name} holds page ${meta.id}; ${moveHome(db, root, name, meta)}, ${REINDEX_AGAIN}`);
}

function passTagsOn(db: Database.Database, root: string, tags: readonly string[], twin: string): void {
  const page = findPage(db, twin);
  const { tags: held } = heldMeta(root, page);
  if (tags.every((t) => held.includes(t))) return;
  writeFlushed(join(root, markName("tagging", twin, Date.now())), "");
  setIndexedTags(db, twin, writeTags(root, page, tags));
}

function yieldTo(db: Database.Database, root: string, name: string, meta: PageMeta, twin: string): void {
  removeIndexed(db, meta.id);
  try {
    passTagsOn(db, root, meta.tags, twin);
  } catch (err) {
    if (isIndexFault(err)) throw err;
    throw new Error(`the tags of ${name} cannot be written to ${listedDir(db, twin) ?? twin}, the new copy of its page (${causeOf(err)}); put that right, or move ${name} out of the library if its tags can go, ${REINDEX_AGAIN}`, { cause: err });
  }
  renameSync(join(root, name), join(root, deletedName(name)));
}

function listAgain(db: Database.Database, root: string, name: string, id: string): void {
  if (listedDir(db, id)) return;
  refuseIfAnother(db, root, name, id);
  const entry = readToSettle(name, () => readCaptureFolder(root, name));
  const twin = listedTwin(db, root, entry.meta, name);
  if (twin) return yieldTo(db, root, name, entry.meta, twin);
  const dir = captureFolder(entry.meta);
  refuseIfTaken(db, root, dir, name, id);
  indexEntry(db, { ...entry, dir });
}

function putBack(db: Database.Database, root: string, name: string, id: string): void {
  const dir = listedDir(db, id);
  if (!dir) return;
  refuseIfAnother(db, root, name, id);
  refuseIfTaken(db, root, dir, name, id);
  const meta = metaOrNull(root, name);
  const twin = meta && listedTwin(db, root, meta, name);
  if (twin) return yieldTo(db, root, name, meta, twin);
  moveBack(root, name, dir, `, ${REINDEX_AGAIN}`);
}

function unlistMissing(db: Database.Database, root: string, id: string): void {
  const dir = listedDir(db, id);
  if (dir && !isReached(root, dir, `, ${REINDEX_AGAIN}`)) removeIndexed(db, id);
}

export function settleDeletes(db: Database.Database, root: string): Skipped[] {
  if (![...listMarked(root, "deleting"), ...listMarked(root, "deleted")].length) return [];
  const failed: Skipped[] = [];
  const attempt = (name: string, run: () => void): boolean => {
    const locked = db.inTransaction;
    try {
      run();
      return true;
    } catch (err) {
      if (isIndexFault(err) || (locked && !db.inTransaction)) throw err;
      failed.push({ dir: name, reason: `a delete that did not finish: ${firstLine(err)}` });
      return false;
    }
  };
  const list = db.transaction(() => {
    for (const { name, id } of listMarked(root, "deleting")) attempt(name, () => listAgain(db, root, name, id));
  });
  const move = db.transaction(() => {
    for (const { name, id } of listMarked(root, "deleting")) attempt(name, () => putBack(db, root, name, id));
    return listMarked(root, "deleted").filter(({ name, id }) => attempt(name, () => unlistMissing(db, root, id)));
  });
  list.immediate();
  for (const { name } of move.immediate()) attempt(name, () => eraseMarked(root, name));
  return failed;
}

function holdsListed(root: string, row: { id: string; dir: string }, from?: string, isSame: (held: PageMeta) => boolean = () => true): boolean {
  try {
    if (!isCaptureDir(row.dir)) return false;
    const held = readListableMeta(root, row.dir);
    return held.id === row.id && isSame(held) && [ARCHIVE_FILE, ...filesIn(root, from)].every((name) => holdsFile(root, row.dir, name, held.bytes) && !isLost(root, from, row.dir, name));
  } catch {
    return false;
  }
}

function filesIn(root: string, dir: string | undefined): string[] {
  if (dir === undefined || !existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir)).filter((name) => !name.startsWith(".") && !isTempName(name));
}

const isLost = (root: string, from: string | undefined, to: string, name: string): boolean =>
  from !== undefined && name !== META_FILE && !SIZE_OF.has(name) && !readFileSync(join(root, from, name)).equals(readFileSync(join(root, to, name)));

function sameSource(db: Database.Database, root: string, meta: PageMeta, dir?: string): string | null {
  if (!meta.sourceSha256) return null;
  const rows = reading(db, () => db.prepare("SELECT id, dir FROM pages WHERE url_key = ? AND id <> ?").all(urlKey(meta.url), meta.id)) as Array<{ id: string; dir: string }>;
  const isSame = (held: PageMeta) => urlKey(held.url) === urlKey(meta.url) && held.sourceSha256 === meta.sourceSha256;
  return rows.find((row) => holdsListed(root, row, dir, isSame))?.id ?? null;
}

export function listedTwin(db: Database.Database, root: string, meta: PageMeta, dir?: string): string | null {
  const rows = reading(db, () => db.prepare("SELECT id, dir FROM pages WHERE url_key = ? AND sha256 = ? AND id <> ?").all(urlKey(meta.url), meta.sha256 ?? null, meta.id)) as Array<{ id: string; dir: string }>;
  const isSame = (held: PageMeta) => urlKey(held.url) === urlKey(meta.url) && held.sha256 === meta.sha256;
  return rows.find((row) => holdsListed(root, row, dir, isSame))?.id ?? sameSource(db, root, meta, dir);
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
  const trash = markName("deleting", id, Date.now());
  let movedFrom: string | null = null;
  db.exec("BEGIN IMMEDIATE");
  try {
    const page = findPage(db, id);
    const { found, unreached } = foldersOf(root, page);
    const holders = [...found, ...leftBehind(db, root, id)];
    if (holders.length > 1) throw new LibraryError("delete-many", `more than one folder holds page ${id} (${holders.join(", ")}): not deleted; move all but one out of the library, ${DELETE_AGAIN}`);
    const [holder] = holders;
    if (holder) {
      moveAside(root, holder, trash);
      movedFrom = holder;
    } else refuseIfAnyUnreached(root, unreached);
    removeIndexed(db, id);
    db.exec("COMMIT");
    return { page, trash: movedFrom && trash };
  } catch (err) {
    try {
      if (movedFrom && existsSync(join(root, trash))) {
        moveBack(root, trash, movedFrom);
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
    throw new LibraryError("delete-undone", `not deleted: the files are back in ${dir}, but not indexed${whyAndWhat(err, "pa reindex adds them")}`, { cause: err });
  }
}

export function removePage(run: Index["run"], root: string, id: string): PageRecord {
  let undone: string | null = null;
  const { page, trash } = run((db) => {
    if (undone && existsSync(join(root, undone))) listUndone(db, root, undone);
    clearOnce(db, (err) => {
      if (isBusy(err)) throw err;
      warnNotCleared(err);
    });
    const unlisted = unlistPage(db, root, id, (dir) => (undone = dir));
    emptyLog(db);
    return unlisted;
  });
  if (!trash) return page;
  const marked = markDeleted(run, root, trash, id);
  if (!marked) return isListedAgain(run, id) ? removePage(run, root, id) : page;
  try {
    eraseMarked(root, marked);
  } catch (err) {
    throw new LibraryError("delete-unerased", `${id} left the library, but its files are still in ${marked} (${firstLine(err)}): pa reindex erases them`, { cause: err });
  }
  return page;
}
