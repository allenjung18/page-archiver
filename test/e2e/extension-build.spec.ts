import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const repo = fileURLToPath(new URL("../../", import.meta.url));

function extensionCopy(root: string) {
  const at = join(root, "extension");
  for (const part of ["build.mjs", "src", "static"]) cpSync(join(repo, "packages/extension", part), join(at, part), { recursive: true });
  symlinkSync(join(repo, "node_modules"), join(root, "node_modules"));
  symlinkSync(join(repo, "packages/core"), join(root, "core"));
  return { at, out: join(at, "dist", "unpacked"), build: () => execFileSync(process.execPath, [join(at, "build.mjs")], { stdio: "pipe" }) };
}

const contents = (dir: string) => Object.fromEntries(readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), "utf8")]));

test("a build that fails leaves the last built extension as it was", () => {
  const ext = extensionCopy(test.info().outputPath("copy"));
  ext.build();
  const before = contents(ext.out);
  expect(before["popup.js"]!.length, "the popup carries no parser").toBeLessThan(40_000);
  appendFileSync(join(ext.at, "src/popup.ts"), "\nconst = ;\n");
  expect(ext.build).toThrow();
  expect(contents(ext.out)).toEqual(before);
  expect(readdirSync(join(ext.at, "dist"))).toEqual(["unpacked"]);
});

for (const name of ["unpacked", "unpacked.next"]) {
  test(`a build replaces a link at dist/${name}, and keeps what the link pointed to`, () => {
    const ext = extensionCopy(test.info().outputPath("copy"));
    const elsewhere = test.info().outputPath("elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "mine.txt"), "mine");
    mkdirSync(join(ext.at, "dist"));
    symlinkSync(elsewhere, join(ext.at, "dist", name));
    ext.build();
    expect(contents(elsewhere)).toEqual({ "mine.txt": "mine" });
    expect(lstatSync(ext.out).isDirectory()).toBe(true);
    expect(readdirSync(ext.out)).toContain("manifest.json");
  });
}
