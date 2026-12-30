import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { ARCHIVE_FILE, TOOL_NAME } from "./archive.ts";
import { MHTML_FILE } from "./extras/mhtml.ts";
import { READER_FILE } from "./extras/reader.ts";
import { PDF_FILE, PNG_FILE } from "./extras/shot.ts";
import { META_FILE, type PageMeta } from "./meta.ts";

export const CAPTURE_FILES = [ARCHIVE_FILE, READER_FILE, MHTML_FILE, PNG_FILE, PDF_FILE, META_FILE] as const;

export const EARLIER = "earlier";
export const UNFINISHED_META = `${META_FILE}.tmp`;

const META_FIRST = [META_FILE, ...CAPTURE_FILES.filter((f) => f !== META_FILE)];
const KIND_OF: Record<string, keyof PageMeta["bytes"]> = { [ARCHIVE_FILE]: "archive", [READER_FILE]: "reader", [MHTML_FILE]: "mhtml", [PNG_FILE]: "png", [PDF_FILE]: "pdf" };
const CLAIM = ".page-archiver-saving";
const TAKEN = new Set<string | undefined>(["ENOTEMPTY", "EEXIST"]);
const WORK = /^\.page-archiver-([1-9]\d*)-\w+$/;

export interface Held {
  names: string[];
  id: string | null;
  cutOff: boolean;
}

type Vouched = Pick<PageMeta, "id" | "bytes">;

export interface Work {
  own: string;
  at: string;
}

const typeOf = (path: string) => lstatSync(path, { throwIfNoEntry: false });

function foldersIn(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [e.name] : []));
  } catch (err) {
    if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return [];
    throw err;
  }
}

function isRunning(name: string): boolean {
  const pid = WORK.exec(name)?.[1];
  if (!pid) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const claimant = (dir: string): string | undefined => foldersIn(join(dir, CLAIM)).find((name) => WORK.test(name));

function refuseBusy(dir: string, owner = claimant(dir)): void {
  if (owner && isRunning(owner)) {
    throw new Error(`not saved: another save is writing to ${dir}; when none is running, move ${join(dir, CLAIM)} out of it and save again`);
  }
}

export function leftovers(dir: string): string[] {
  return foldersIn(dir).filter((name) => name.startsWith(".page-archiver-") && !isRunning(name === CLAIM ? (claimant(dir) ?? name) : name));
}

export function earlierLeft(dir: string): string | undefined {
  return leftovers(dir)
    .map((name) => join(dir, name, EARLIER))
    .find((earlier) => existsSync(join(earlier, META_FILE)));
}

function readOwnMeta(file: string): Vouched | null {
  try {
    const meta = JSON.parse(readFileSync(file, "utf8")) as Partial<PageMeta> | null;
    if (meta?.tool?.name !== TOOL_NAME || typeof meta.id !== "string" || !meta.bytes || typeof meta.bytes !== "object") return null;
    return { id: meta.id, bytes: meta.bytes };
  } catch {
    return null;
  }
}

const unnamed = (names: string[], { bytes }: Vouched) => names.find((name) => KIND_OF[name] && !(KIND_OF[name] in bytes));

function wasCutOff(dir: string, names: string[]): boolean {
  const metas = leftovers(dir).flatMap((name) => [join(dir, name, UNFINISHED_META), join(dir, name, EARLIER, META_FILE)]);
  return [join(dir, UNFINISHED_META), ...metas].some((file) => {
    const meta = readOwnMeta(file);
    return meta && names.every((name) => meta.bytes[KIND_OF[name]!] === typeOf(join(dir, name))?.size);
  });
}

export function heldIn(dir: string): Held {
  const names = META_FIRST.filter((name) => typeOf(join(dir, name)));
  const folder = names.find((name) => typeOf(join(dir, name))?.isDirectory());
  if (folder) throw new Error(`${join(dir, folder)} is a folder, not a file of a capture`);
  if (!names.length) return { names, id: null, cutOff: false };
  const refuse = (why: string) =>
    new Error(`not saved: ${dir} holds ${names.join(", ")}, but ${why}, so a save there could erase files page-archiver did not write; move them away, or save to another folder`);
  if (!names.includes(META_FILE)) {
    if (wasCutOff(dir, names)) return { names, id: null, cutOff: true };
    throw refuse(`no ${META_FILE}`);
  }
  const meta = readOwnMeta(join(dir, META_FILE));
  if (!meta) throw refuse(`its ${META_FILE} is not one of page-archiver's`);
  const other = unnamed(names, meta);
  if (other) throw refuse(`its ${META_FILE} names no ${other}`);
  return { names, id: meta.id, cutOff: false };
}

export function lookIn(dir: string): Held {
  refuseBusy(dir);
  try {
    return heldIn(dir);
  } catch (err) {
    refuseBusy(dir);
    throw err;
  }
}

export async function openWork(dir: string): Promise<Work> {
  await mkdir(dir, { recursive: true });
  const own = await mkdtemp(join(dir, `.page-archiver-${process.pid}-`));
  await mkdir(join(own, basename(own)));
  return { own, at: own };
}

export async function claim(dir: string, work: Work): Promise<void> {
  const held = join(dir, CLAIM);
  for (let tries = 1; work.at !== held; tries++) {
    try {
      await rename(work.own, held);
      work.at = held;
    } catch (err) {
      const dead = claimant(dir);
      refuseBusy(dir, dead);
      if (tries === 5 || !TAKEN.has((err as NodeJS.ErrnoException).code)) throw err;
      if (dead) await rename(held, join(dir, dead)).catch(() => undefined);
    }
  }
}

export async function release(work: Work): Promise<void> {
  if (work.at === work.own) return;
  await rename(work.at, work.own);
  work.at = work.own;
}

export async function closeWork(work: Work, keepEarlier = false): Promise<void> {
  try {
    await release(work);
    await rm(keepEarlier ? join(work.own, basename(work.own)) : work.own, { recursive: true, force: true });
  } catch {
    return;
  }
}
