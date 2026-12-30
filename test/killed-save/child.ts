import fs, { readSync, writeSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";

export interface Stop {
  when: "before" | "after";
  call: "write" | "move" | "erase";
  path: string;
  nth?: number;
}

export interface Job {
  root: string;
  html?: string;
  tag?: string;
  tags: string[];
  stops: Stop[];
}

type Call = (...args: unknown[]) => unknown;

registerHooks({
  resolve(specifier, context, next) {
    const [, pkg, entry = "index"] = /^@page-archiver\/([a-z]+)(?:\/([a-z]+))?$/.exec(specifier) ?? [];
    return next(pkg ? new URL(`../../packages/${pkg}/src/${entry}.ts`, import.meta.url).href : specifier, context);
  },
});

const { root, html, tag, tags, stops } = JSON.parse(process.argv[2]!) as Job;
let seen = 0;

function waitForParent(): void {
  writeSync(1, "stopped\n");
  if (readSync(0, Buffer.alloc(1)) === 0) process.exit(3);
  stops.shift();
  seen = 0;
}

function pass(when: Stop["when"], call: Stop["call"], path: string): void {
  const [stop] = stops;
  if (!stop || stop.when !== when || stop.call !== call || !new RegExp(stop.path).test(path)) return;
  if (++seen === (stop.nth ?? 1)) waitForParent();
}

function watch(on: Record<string, Call>, name: string, call: Stop["call"], pathAt: number): void {
  const real = on[name]!;
  on[name] = (...args) => {
    const path = String(args[pathAt]);
    pass("before", call, path);
    const result = real(...args);
    if (!(result instanceof Promise)) {
      pass("after", call, path);
      return result;
    }
    return result.then((value: unknown) => {
      pass("after", call, path);
      return value;
    });
  };
}

for (const [on, suffix] of [[fs, "Sync"], [fs.promises, ""]] as const) {
  const calls = on as unknown as Record<string, Call>;
  watch(calls, `writeFile${suffix}`, "write", 0);
  watch(calls, `rename${suffix}`, "move", 1);
  watch(calls, `rm${suffix}`, "erase", 0);
}
syncBuiltinESMExports();

const { openLibrary } = await import("@page-archiver/library");
const lib = openLibrary(root);
if (tag) lib.tag(tag, tags);
if (html) await lib.importHtml(html, { tags });
