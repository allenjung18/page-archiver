import type Database from "better-sqlite3";
import { withoutWaiting } from "./erase.ts";
import { listCaptureFolders } from "./layout.ts";
import { beingWritten } from "./marks.ts";
import { LEFT_OUT } from "./schema.ts";

export const TELL_AGAIN_MS = 24 * 60 * 60 * 1000;

function countLeftOut(db: Database.Database, root: string, atMost: number): number {
  try {
    const listed = new Set(db.prepare("SELECT dir FROM pages").pluck().all());
    const writing = beingWritten(root);
    return Math.min(atMost, listCaptureFolders(root).filter((dir) => !listed.has(dir) && !writing.has(dir)).length);
  } catch {
    return atMost;
  }
}

function setTold(db: Database.Database): void {
  db.prepare(`UPDATE ${LEFT_OUT} SET told_at = ?`).run(Date.now());
}

function tell(db: Database.Database, root: string): void {
  const kept = db.prepare(`SELECT folders, told_at AS toldAt FROM ${LEFT_OUT}`).get() as { folders: number; toldAt: number | null } | undefined;
  if (!kept || (kept.toldAt !== null && Math.abs(Date.now() - kept.toldAt) < TELL_AGAIN_MS)) return;
  const count = countLeftOut(db, root, kept.folders);
  if (!count) return void db.exec(`DELETE FROM ${LEFT_OUT}`);
  console.warn(`${count} ${count === 1 ? "folder was" : "folders were"} left out when the index of ${root} was built: run pa reindex, which names each one and says why`);
  setTold(db);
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

export function markTold(db: Database.Database): void {
  unlessBusy(db, () => setTold(db));
}
