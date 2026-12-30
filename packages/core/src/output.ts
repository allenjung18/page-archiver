import { randomBytes } from "node:crypto";
import { constants, statSync } from "node:fs";
import { access, chmod, mkdir, readlink, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { writeCapture } from "./capture-files.ts";
import { heldIn, lookIn } from "./capture-folder.ts";
import type { Archive, CaptureOptions } from "./capture.ts";

export interface Output {
  answered(status: number): void;
  write(archive: Archive): Promise<void>;
}

const statOf = (file: string) => statSync(file, { throwIfNoEntry: false });

function holdsFile(file: string): boolean {
  const there = statOf(file);
  return Boolean(there?.isFile() && there.size);
}

async function linkEnd(file: string): Promise<string> {
  try {
    return await realpath(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    const next = await readlink(file).catch(() => null);
    return next === null ? file : linkEnd(resolve(await realpath(dirname(file)), next));
  }
}

export async function writeWhole(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const old = statOf(file);
  if (old && !old.isFile()) return writeFile(file, text, "utf8");
  const target = await linkEnd(file);
  if (old) await access(target, constants.W_OK);
  const mode = old ? old.mode & 0o777 : 0o666;
  const temp = join(dirname(target), `.page-archiver-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  try {
    await writeFile(temp, text, { encoding: "utf8", flag: "wx", flush: true, mode });
    if (old) await chmod(temp, mode);
    await rename(temp, target);
  } catch (err) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export function openOutput({ outDir, outFile }: Pick<CaptureOptions, "outDir" | "outFile">): Output {
  if (outDir && outFile) throw new Error("capture takes outDir or outFile, not both");
  const before = outDir ? lookIn(outDir) : undefined;
  let status = 0;
  const refuseError = () => {
    if (status < 400) return;
    const kept = outDir && heldIn(outDir).names.length ? outDir : outFile && holdsFile(outFile) ? outFile : undefined;
    if (kept) throw new Error(`not saved: the page answered HTTP ${status}, and ${kept} holds an earlier save, which stays as it was; save to another path to keep this answer`);
  };
  return {
    answered(answer) {
      status = answer;
      refuseError();
    },
    async write(archive) {
      if (outFile) {
        refuseError();
        await writeWhole(outFile, archive.html);
        archive.file = outFile;
      } else if (outDir) {
        archive.files = await writeCapture(outDir, archive, before);
        archive.file = archive.files.archive;
      }
    },
  };
}
