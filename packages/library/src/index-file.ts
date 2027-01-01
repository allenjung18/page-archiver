import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, renameSync, statSync } from "node:fs";
import { printable } from "@page-archiver/core";
import Database from "better-sqlite3";
import { DB_FILE } from "./layout.ts";
import { IndexVersionError } from "./shape.ts";

export const APPLICATION_ID = 0x50414c42;
export const TEXT_INDEX = "pages_fts";
export const UNSPACED_INDEX = "pages_fts_unspaced";
export const TEXT_INDEXES = [UNSPACED_INDEX, TEXT_INDEX] as const;
const SQLITE_MAGIC = "SQLite format 3\0";
const APPLICATION_ID_AT = 68;
const WAL_VERSIONS_AT = [18, 19];
const UNMARKED_INDEX = "page_versions pages pages_captured_at pages_fts pages_fts_config pages_fts_content pages_fts_data pages_fts_docsize pages_fts_idx pages_url_key";

export function isLost(err: unknown): boolean {
  const code = (err as { code?: string }).code ?? "";
  return code === "SQLITE_NOTADB" || code === "SQLITE_READONLY_DBMOVED" || code.startsWith("SQLITE_CORRUPT");
}

export const isIndexFault = (err: unknown): boolean => err instanceof IndexVersionError || isLost(err) || ((err as { code?: string }).code ?? "").startsWith("SQLITE_IOERR");

export const isSqlError = (err: unknown) => (err as { code?: string } | undefined)?.code === "SQLITE_ERROR";

const statOf = (path: string) => statSync(path, { bigint: true, throwIfNoEntry: false });
export const inodeOf = (path: string) => statOf(path)?.ino;

function createEmpty(path: string): bigint {
  const fd = openSync(path, "a");
  try {
    return fstatSync(fd, { bigint: true }).ino;
  } finally {
    closeSync(fd);
  }
}

function headerOf(path: string): Buffer {
  const header = Buffer.alloc(APPLICATION_ID_AT + 4);
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return header;
    throw err;
  }
  try {
    readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  return header;
}

const isUnwritten = (header: Buffer): boolean => header.every((byte) => byte === 0);

function headerId(path: string): number | undefined {
  const header = headerOf(path);
  if (!isUnwritten(header) && header.toString("latin1", 0, SQLITE_MAGIC.length) !== SQLITE_MAGIC) return undefined;
  return header.readUInt32BE(APPLICATION_ID_AT);
}

export function assertMayOpen(path: string): void {
  const id = headerId(path);
  if (id !== 0 && id !== APPLICATION_ID) throw notOurs(path);
}

const notOurs = (path: string) =>
  new Error(`${path} is not a page-archiver index, or is too damaged to tell: choose another library folder, or move that file away together with any -journal, -wal or -shm file beside it`);

const SIDE_FILES = ["-journal", "-wal", "-shm"];
const INDEX_FILES = ["", ...SIDE_FILES].map((suffix) => DB_FILE + suffix);

export const isIndexFile = (name: string): boolean => INDEX_FILES.includes(name.toLowerCase());

const LOOK_AGAIN_FOR_MS = 250;
const LOOK_AGAIN_EVERY_MS = 10;

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function findOrCreate(path: string): bigint {
  const until = performance.now() + LOOK_AGAIN_FOR_MS;
  for (;;) {
    const found = inodeOf(path);
    if (found !== undefined) return found;
    const left = SIDE_FILES.find((suffix) => existsSync(path + suffix));
    if (left === undefined) return createEmpty(path);
    if (performance.now() < until || inodeOf(path) !== undefined) {
      pause(LOOK_AGAIN_EVERY_MS);
      continue;
    }
    throw new Error(`${path}${left} is there without ${DB_FILE}, and a new index could destroy it: put it with the file it belongs to, or delete it if that was a page-archiver index`);
  }
}

export function openFound(path: string, inode: bigint): Database.Database | undefined {
  try {
    return new Database(path, { fileMustExist: true });
  } catch (err) {
    if (inodeOf(path) === inode) throw err;
    return undefined;
  }
}

function keptName(path: string): string | undefined {
  const file = statOf(path);
  return file && `${path}.bad-${file.birthtime.toISOString().replace(/[:.]/g, "-")}-${file.ino}`;
}

export function isHalfSetAside(path: string): boolean {
  const kept = keptName(path);
  return kept !== undefined && SIDE_FILES.some((suffix) => existsSync(kept + suffix));
}

export function setAside(path: string, judged: bigint, knownOurs: boolean, busyTimeoutMs: number): boolean {
  const lock = new Database(`${path}.lock`, { timeout: busyTimeoutMs });
  try {
    return lock.transaction(() => renameJudged(path, judged, knownOurs)).immediate();
  } catch (err) {
    if (!isLost(err)) throw err;
    throw new Error(`${path} could not be set aside, because ${path}.lock is not a lock file: delete ${path}.lock and run this again`, { cause: err });
  } finally {
    lock.close();
  }
}

function renameJudged(path: string, judged: bigint, knownOurs: boolean): boolean {
  const kept = keptName(path);
  if (kept === undefined || inodeOf(path) !== judged) return false;
  const id = headerId(path);
  if (id !== APPLICATION_ID && !(knownOurs && id === 0)) throw notOurs(path);
  console.warn(printable(`${path} could not be read as an index: keeping it as ${kept}, and building a new one from the folders`));
  for (const suffix of [...SIDE_FILES, ""]) keep(path + suffix, kept + suffix);
  return true;
}

function keep(from: string, to: string): void {
  while (existsSync(to)) to += "-again";
  try {
    renameSync(from, to);
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") throw err;
  }
}

export const idOf = (db: Database.Database) => db.pragma("application_id", { simple: true });

export function isOurs(db: Database.Database): boolean {
  const id = idOf(db);
  if (id === APPLICATION_ID) return true;
  const names = db.prepare("SELECT name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' ORDER BY name").pluck().all().join(" ");
  const unused = names === "" && db.pragma("user_version", { simple: true }) === 0;
  return id === 0 && (unused || names === UNMARKED_INDEX);
}

export function assertOurs(db: Database.Database): void {
  if (db.transaction(isOurs)(db)) return;
  throw notOurs(db.name);
}

export function holds(db: Database.Database, check: (db: Database.Database) => boolean): boolean {
  try {
    return db.transaction(check)(db);
  } catch {
    return false;
  }
}

export function hasBrokenText(db: Database.Database): boolean {
  return isOurs(db) && TEXT_INDEXES.some((index) => isBroken(db, index));
}

function isBroken(db: Database.Database, index: string): boolean {
  const listed = db.prepare("SELECT 1 FROM sqlite_master WHERE sql GLOB ?").get(`CREATE VIRTUAL TABLE ${index} USING fts5 (*`) !== undefined;
  if (!listed) return false;
  try {
    db.prepare(`SELECT rowid FROM ${index} LIMIT 1`).get();
    db.prepare(`SELECT id FROM ${index}_docsize LIMIT 1`).get();
    return false;
  } catch (err) {
    return isSqlError(err);
  }
}

function readsAsOurs(path: string): boolean {
  const copy = readFileSync(path);
  for (const at of WAL_VERSIONS_AT) if (copy[at] === 2) copy[at] = 1;
  const db = new Database(copy);
  try {
    return isOurs(db);
  } finally {
    db.close();
  }
}

export function mayBeIndex(path: string): boolean {
  try {
    const found = statOf(path);
    if (!found) return SIDE_FILES.some((suffix) => existsSync(path + suffix));
    if (!found.isFile()) return false;
    const id = headerId(path);
    if (id !== 0) return id === undefined || id === APPLICATION_ID;
    return !isUnwritten(headerOf(`${path}-journal`)) || readsAsOurs(path);
  } catch {
    return true;
  }
}
