import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { withoutWaiting, writesElsewhere } from "./erase.ts";
import { listCaptureFolders } from "./layout.ts";
import { beingWritten } from "./marks.ts";
import { LEFT_OUT } from "./schema.ts";

export const TELL_AGAIN_MS = 24 * 60 * 60 * 1000;

interface Kept {
  folders: number;
  toldAt: number | null;
}

interface Count {
  leftOut: number;
  isUnsettled: boolean;
}

const FOLDER_LEVELS = [/^\d{4}$/, /^\d{2}$/, /^[^.]/];

function holdsUnseen(folder: string, [names, ...below] = FOLDER_LEVELS): boolean {
  if (!names || !statSync(folder).isDirectory()) return false;
  return readdirSync(folder)
    .filter((name) => names.test(name))
    .map((name) => join(folder, name))
    .some((path) => !existsSync(path) || holdsUnseen(path, below));
}

function countLeftOut(db: Database.Database, root: string, atMost: number): Count {
  try {
    const wasUnseen = holdsUnseen(root);
    const found = listCaptureFolders(root);
    const writing = beingWritten(root);
    const listed = new Set(db.prepare("SELECT dir FROM pages").pluck().all());
    const unlisted = found.filter((dir) => !listed.has(dir) && existsSync(join(root, dir)));
    const leftOut = unlisted.filter((dir) => !writing.has(dir)).length;
    return { leftOut: Math.min(atMost, leftOut), isUnsettled: leftOut < unlisted.length || wasUnseen || holdsUnseen(root) };
  } catch {
    return { leftOut: atMost, isUnsettled: false };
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
  const readKept = db.transaction(() => {
    const found = db.prepare(`SELECT folders, told_at AS toldAt FROM ${LEFT_OUT}`).get() as Kept | undefined;
    return found && { ...found, version: writesElsewhere(db) };
  });
  const kept = readKept();
  if (!kept || (kept.toldAt !== null && Math.abs(Date.now() - kept.toldAt) < TELL_AGAIN_MS)) return;
  const { leftOut, isUnsettled } = countLeftOut(db, root, kept.folders);
  if (!leftOut && isUnsettled) return;
  if (leftOut) console.warn(`${leftOut} ${leftOut === 1 ? "folder was" : "folders were"} left out when the index of ${root} was built: run pa reindex, which names each one and says why`);
  unlessWritten(db, kept.version, () => {
    if (leftOut) setTold(db);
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
