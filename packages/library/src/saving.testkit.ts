import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { META_FILE } from "@page-archiver/core";
import Database from "better-sqlite3";
import { removeIndexed } from "./db.ts";
import { DB_FILE } from "./layout.ts";
import { openLibrary, type Library } from "./library.ts";
import type { PageRecord } from "./search.ts";

export const URL_ = "https://blog.example/kelp";
export const DEAD = 999_999_999;

export const page = (body = "The zanzibarite shelf is where the urchins gather.") => `<!DOCTYPE html><html lang="en"><!--
 Page saved with SingleFile
 url: ${URL_}
 saved date: 2026-05-01T08:30:00Z
--><head><meta charset="utf-8"><title>Kelp in Winter</title></head><body><article><h1>Kelp in Winter</h1><p>${body}</p></article></body></html>`;

export function newLibrary(): { root: string; lib: Library } {
  const root = mkdtempSync(join(tmpdir(), "pa-saving-"));
  return { root, lib: openLibrary(root, { busyTimeoutMs: 50 }) };
}

export function removeLibrary(lib: Library, root: string): void {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  lib.close();
  rmSync(root, { recursive: true, force: true });
}

export function reopened(lib: Library, root: string): Library {
  lib.close();
  return openLibrary(root, { busyTimeoutMs: 50 });
}

export const hiddenIn = (root: string) => readdirSync(root).filter((name) => /^\.(saving|tagging|delet)/.test(name));
export const markIn = (root: string, saved: { id: string; dir: string }, pid = DEAD) => writeFileSync(join(root, `.saving-${saved.id}-${pid}`), saved.dir);

export const unlistIn = (lib: Library, root: string, saved: PageRecord, pid = DEAD) => {
  removeIndexed(lib.db, saved.id);
  markIn(root, saved, pid);
};

export const atPidCheck = (nth: number, use: () => void) => {
  const kill = process.kill.bind(process);
  let checks = 0;
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (++checks === nth) use();
    return kill(pid, signal);
  });
};

export const twinIn = (root: string, saved: PageRecord): PageRecord => {
  const id = "0twin0twin00";
  const dir = `2026/05/kelp-in-winter-${id}`;
  cpSync(join(root, saved.dir), join(root, dir), { recursive: true });
  const meta = JSON.parse(readFileSync(join(root, dir, META_FILE), "utf8")) as object;
  writeFileSync(join(root, dir, META_FILE), JSON.stringify({ ...meta, id }));
  return { ...saved, id, dir };
};

export async function saveCutOffIn(lib: Library, root: string, tags: string[] = []): Promise<void> {
  const other = new Database(join(root, DB_FILE));
  other.exec("BEGIN IMMEDIATE");
  try {
    await expect(lib.importHtml(page(), { tags })).rejects.toThrow("but not indexed");
  } finally {
    other.exec("ROLLBACK");
    other.close();
  }
  expect(lib.list()).toEqual([]);
}

export const whenLookingForACopyIn = (lib: Library, use: () => void) => {
  const prepare = lib.db.prepare.bind(lib.db);
  const transaction = lib.db.transaction.bind(lib.db);
  let isPartOfAChange = false;
  vi.spyOn(lib.db, "transaction").mockImplementation((fn) => {
    isPartOfAChange = lib.db.inTransaction;
    return transaction(fn);
  });
  vi.spyOn(lib.db, "prepare").mockImplementation((sql: string) => {
    if (isPartOfAChange && sql.includes("sha256 = ?")) use();
    return prepare(sql) as never;
  });
};
