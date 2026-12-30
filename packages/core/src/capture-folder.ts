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
const KIND_OF: Record<string, keyof PageMeta["bytes"]> = { [READER_FILE]: "reader", [MHTML_FILE]: "mhtml", [PNG_FILE]: "png", [PDF_FILE]: "pdf" };
const CLAIM = ".page-archiver-saving";
const TAKEN = new Set<string | undefined>(["ENOTEMPTY", "EEXIST"]);
const WORK = /^\.page-archiver-(\d+)-\w+$/;

export interface Held {
  names: string[];
  id: string | null;
}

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

function refuseBusy(dir: string): void {
  const owner = claimant(dir);
  if (owner && isRunning(owner)) {
    throw new Error(`not saved: another save is writing to ${dir}; when none is running, move ${join(dir, CLAIM)} out of it and save again`);
  }
}

export function leftovers(dir: string, finished?: string): string[] {
  return foldersIn(dir).filter((name) => {
    if (!name.startsWith(".page-archiver-")) return false;
    const owner = name === CLAIM ? (claimant(dir) ?? name) : name;
    return owner === finished || !isRunning(owner);
  });
}

function wasCutOff(dir: string): boolean {
  return Boolean(typeOf(join(dir, UNFINISHED_META))?.isFile()) || leftovers(dir).some((name) => existsSync(join(dir, name, EARLIER)));
}

function readOwnMeta(dir: string): Pick<PageMeta, "id" | "bytes"> | null {
  try {
    const meta = JSON.parse(readFileSync(join(dir, META_FILE), "utf8")) as Partial<PageMeta> | null;
    if (meta?.tool?.name !== TOOL_NAME || typeof meta.id !== "string" || !meta.bytes) return null;
    return { id: meta.id, bytes: meta.bytes };
  } catch {
    return null;
  }
}

export function heldIn(dir: string): Held {
  const names = META_FIRST.filter((name) => typeOf(join(dir, name)));
  const folder = names.find((name) => typeOf(join(dir, name))?.isDirectory());
  if (folder) throw new Error(`${join(dir, folder)} is a folder, not a file of a capture`);
  if (!names.length) return { names, id: null };
  const refuse = (why: string) =>
    new Error(`not saved: ${dir} holds ${names.join(", ")}, but ${why}, so a save there could erase files page-archiver did not write; move them away, or save to another folder`);
  if (!names.includes(META_FILE)) {
    if (wasCutOff(dir)) return { names, id: null };
    throw refuse(`no ${META_FILE}`);
  }
  const meta = readOwnMeta(dir);
  if (!meta) throw refuse(`its ${META_FILE} is not one of page-archiver's`);
  const other = names.find((name) => KIND_OF[name] && !(KIND_OF[name] in meta.bytes));
  if (other) throw refuse(`its ${META_FILE} names no ${other}`);
  return { names, id: meta.id };
}

export function lookIn(dir: string): Held {
  refuseBusy(dir);
  return heldIn(dir);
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
      refuseBusy(dir);
      if (tries === 5 || !TAKEN.has((err as NodeJS.ErrnoException).code)) throw err;
      const dead = claimant(dir);
      if (dead) await rename(held, join(dir, dead)).catch(() => undefined);
    }
  }
}

export async function release(work: Work): Promise<void> {
  if (work.at === work.own) return;
  await rename(work.at, work.own);
  work.at = work.own;
}

export async function closeWork(work: Work): Promise<void> {
  try {
    await release(work);
    await rm(work.own, { recursive: true, force: true });
  } catch {
    return;
  }
}
