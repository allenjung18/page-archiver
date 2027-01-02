import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { printable } from "@page-archiver/core";
import type Database from "better-sqlite3";
import { withoutWaiting, writesElsewhere } from "./erase.ts";
import { isDir, listCaptureFolders } from "./layout.ts";
import { beingWritten } from "./marks.ts";
import { LEFT_OUT } from "./schema.ts";
import { IndexVersionError, reading } from "./shape.ts";

export const TELL_AGAIN_MS = 24 * 60 * 60 * 1000;

export const UNREACHED =
  "it cannot be reached, as when its disk is not connected: the pages in it are not in the list or the search, and their files were not touched; connect the disk and run pa reindex again. If no disk is missing, check where the link leads, or whether the folder above it may be opened";

interface Kept {
  folders: number;
  toldAt: number | null;
}

interface Count {
  leftOut: number;
  isMore: boolean;
  unreached: string[];
  isUnsettled: boolean;
}

const FOLDER_LEVELS = [/^\d{4}$/, /^\d{2}$/, /^[^.]/];

const NO_PLACE = ["ENOTDIR", "ENAMETOOLONG", "ERR_INVALID_ARG_VALUE"];

export function isNamed(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch (err) {
    return !NO_PLACE.includes((err as NodeJS.ErrnoException).code ?? "");
  }
}

export const isUnreached = (path: string): boolean => !existsSync(path) && isNamed(path);

export function unreachedFolders(root: string, dir = "", [names, ...below] = FOLDER_LEVELS): string[] {
  if (!names) return [];
  return readdirSync(join(root, dir))
    .filter((name) => names.test(name))
    .flatMap((name) => {
      const inner = dir ? `${dir}/${name}` : name;
      const path = join(root, inner);
      if (isDir(path)) return unreachedFolders(root, inner, below);
      return isUnreached(path) ? [inner] : [];
    });
}

export function whyNoLibrary(root: string): string {
  const unreached = isDir(root) ? unreachedFolders(root) : [];
  if (!unreached.length) return `no library in ${root}: check the path, or save or import a page to start one there`;
  return `${root} has no index and no page that can be read, and ${unreached.join(", ")} in it cannot be reached, as when a disk is not connected: connect the disk and run this again. If no disk is missing, check the path and where the link leads`;
}

const isUnder = (link: string, dir: string) => dir === link || dir.startsWith(`${link}/`);

export const mayBeAway = (root: string, dir: string | undefined): boolean => unreachedFolders(root).some((link) => dir === undefined || isUnder(link, dir));

export function stillUnreached(root: string, before: readonly string[], listed: ReadonlySet<string>): string[] {
  const now = unreachedFolders(root);
  if (!before.length) return now;
  const unlisted = listCaptureFolders(root).filter((dir) => !listed.has(dir));
  return [...now, ...before.filter((link) => unlisted.some((dir) => isUnder(link, dir)))];
}

function countLeftOut(db: Database.Database, root: string, atMost: number): Count {
  try {
    const before = unreachedFolders(root);
    const found = listCaptureFolders(root);
    const writing = beingWritten(root);
    const rows = db.prepare("SELECT dir FROM pages").pluck();
    const listed = new Set(reading(db, () => rows.all()) as string[]);
    const unlisted = found.filter((dir) => !listed.has(dir) && existsSync(join(root, dir)));
    const leftOut = unlisted.filter((dir) => !writing.has(dir)).length;
    const now = unreachedFolders(root);
    const unreached = now.filter((link) => before.includes(link) && ![...listed].some((dir) => isUnder(link, dir)));
    const isUnsettled = leftOut < unlisted.length || before.length + now.length > 0;
    return { leftOut: Math.min(atMost, leftOut), isMore: leftOut > atMost, unreached, isUnsettled };
  } catch (err) {
    if (err instanceof IndexVersionError) throw err;
    return { leftOut: atMost, isMore: false, unreached: [], isUnsettled: false };
  }
}

function setTold(db: Database.Database): void {
  db.prepare(`UPDATE ${LEFT_OUT} SET told_at = ?`).run(Date.now());
}

function unlessWritten(db: Database.Database, since: unknown, note: () => void): void {
  const noteIt = db.transaction(() => {
    if (writesElsewhere(db) === since) note();
  });
  noteIt.immediate();
}

function tell(db: Database.Database, root: string): void {
  const kept = reading(db, () => {
    const found = db.prepare(`SELECT folders, told_at AS toldAt FROM ${LEFT_OUT}`).get() as Kept | undefined;
    return found && { ...found, version: writesElsewhere(db) };
  });
  if (!kept || (kept.toldAt !== null && Math.abs(Date.now() - kept.toldAt) < TELL_AGAIN_MS)) return;
  const { leftOut, isMore, unreached, isUnsettled } = countLeftOut(db, root, kept.folders);
  const isTold = leftOut > 0 || unreached.length > 0;
  if (!isTold && isUnsettled) return;
  if (leftOut) {
    const folders = `${isMore ? "at least " : ""}${leftOut} ${leftOut === 1 ? "folder was" : "folders were"}`;
    console.warn(printable(`${folders} left out when the index of ${root} was built: run pa reindex, which names each one and says why`));
  }
  if (unreached.length) {
    console.warn(printable(`${unreached.join(", ")} in ${root} cannot be reached, as when a disk is not connected: the pages there are not in the list or the search, and their files were not touched; connect the disk, then run pa reindex`));
  }
  unlessWritten(db, kept.version, () => {
    if (isTold) setTold(db);
    else db.exec(`DELETE FROM ${LEFT_OUT}`);
  });
}

function unlessBusy(db: Database.Database, use: () => void): void {
  try {
    withoutWaiting(db, use);
  } catch {
    return;
  }
}

export function tellLeftOut(db: Database.Database, root: string): void {
  unlessBusy(db, () => tell(db, root));
}

export function markTold(db: Database.Database, builtAt: unknown): void {
  unlessBusy(db, () => unlessWritten(db, builtAt, () => setTold(db)));
}
