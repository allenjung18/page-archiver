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
  "it cannot be reached, as when its disk is not connected: the pages in it are not in the list or the search, and their files were not touched; connect the disk, or repair or remove the link, then run pa reindex again";

interface Kept {
  folders: number;
  toldAt: number | null;
}

interface Count {
  leftOut: number;
  unreached: string[];
  isUnsettled: boolean;
}

const FOLDER_LEVELS = [/^\d{4}$/, /^\d{2}$/, /^[^.]/];

function isNamed(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

export function unreachedFolders(root: string, dir = "", [names, ...below] = FOLDER_LEVELS): string[] {
  if (!names) return [];
  return readdirSync(join(root, dir))
    .filter((name) => names.test(name))
    .flatMap((name) => {
      const inner = dir ? `${dir}/${name}` : name;
      const path = join(root, inner);
      if (isDir(path)) return unreachedFolders(root, inner, below);
      return !existsSync(path) && isNamed(path) ? [inner] : [];
    });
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
    const holdsListed = (link: string) => [...listed].some((dir) => dir === link || dir.startsWith(`${link}/`));
    const unreached = now.filter((link) => before.includes(link) && !holdsListed(link));
    return { leftOut: Math.min(atMost, leftOut), unreached, isUnsettled: leftOut < unlisted.length || before.length + now.length > 0 };
  } catch (err) {
    if (err instanceof IndexVersionError) throw err;
    return { leftOut: atMost, unreached: [], isUnsettled: false };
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
  const { leftOut, unreached, isUnsettled } = countLeftOut(db, root, kept.folders);
  const isTold = leftOut > 0 || unreached.length > 0;
  if (!isTold && isUnsettled) return;
  if (leftOut) console.warn(`${leftOut} ${leftOut === 1 ? "folder was" : "folders were"} left out when the index of ${root} was built: run pa reindex, which names each one and says why`);
  if (unreached.length) {
    console.warn(`${printable(unreached.join(", "))} in ${root} cannot be reached, as when a disk is not connected: the pages there are not in the list or the search, and their files were not touched; connect the disk, then run pa reindex`);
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
