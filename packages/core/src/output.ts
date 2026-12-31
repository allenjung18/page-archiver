import { randomBytes } from "node:crypto";
import { constants, statSync } from "node:fs";
import { access, chmod, mkdir, readlink, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { writeCapture } from "./capture-files.ts";
import { earlierLeft, lookIn } from "./capture-folder.ts";
import type { Archive, CaptureOptions } from "./capture.ts";

export interface Output {
  answered(status: number): void;
  write(archive: Archive): Promise<void>;
}

export const isDevice = (file: string) => /^\/dev\/(?!shm\/)/.test(resolve(file));
const statOf = (file: string) => statSync(file, { throwIfNoEntry: false });

function holdsFile(file: string): boolean {
  const there = statOf(file);
  return Boolean(there?.isFile() && there.size && !isDevice(file));
}

async function linkEnd(file: string): Promise<string> {
  try {
    return await realpath(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    const at = join(await realpath(dirname(file)), basename(file));
    const next = await readlink(at).catch(() => null);
    if (next === null) return at;
    return linkEnd(isAbsolute(next) ? next : `${dirname(at)}/${next}`);
  }
}

export async function writeWhole(file: string, text: string, check: (path: string) => void = () => undefined): Promise<void> {
  check(file);
  await mkdir(dirname(file), { recursive: true });
  const old = statOf(file);
  if (isDevice(file) || (old && !old.isFile())) return writeFile(file, text, "utf8");
  const target = await linkEnd(file);
  if (old) await access(target, constants.W_OK);
  await access(dirname(target), constants.W_OK).catch((err: unknown) => {
    throw new Error(`not saved: ${file} is written through a new file beside it, and nothing can be written in ${dirname(target)}`, { cause: err });
  });
  const mode = old ? old.mode & 0o777 : 0o666;
  const temp = join(dirname(target), `.page-archiver-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  try {
    await writeFile(temp, text, { encoding: "utf8", flag: "wx", flush: true, mode });
    if (old) await chmod(temp, mode);
    check(file);
    check(target);
    await rename(temp, target);
  } catch (err) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export function openOutput({ outDir: givenDir, outFile, checkOutFile }: Pick<CaptureOptions, "outDir" | "outFile" | "checkOutFile">): Output {
  const outDir = givenDir && normalize(givenDir);
  if (outDir && outFile) throw new Error("capture takes outDir or outFile, not both");
  const before = outDir ? lookIn(outDir) : undefined;
  let status = 0;
  const refuseError = (path = outFile) => {
    if (status < 400) return;
    const kept = outDir ? (lookIn(outDir).names.length ? outDir : earlierLeft(outDir)) : path && holdsFile(path) ? path : undefined;
    if (kept) throw new Error(`not saved: the page answered HTTP ${status}, and ${kept} holds an earlier save, which stays as it was; save to another path to keep this answer`);
  };
  const refuseFile = (path: string) => {
    refuseError(path);
    checkOutFile?.(path);
  };
  return {
    answered(answer) {
      status = answer;
      refuseError();
    },
    async write(archive) {
      if (outFile) {
        await writeWhole(outFile, archive.html, refuseFile);
        archive.file = outFile;
      } else if (outDir) {
        archive.files = await writeCapture(outDir, archive, before);
        archive.file = archive.files.archive;
      }
    },
  };
}
