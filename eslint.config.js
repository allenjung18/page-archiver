import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

const overLimit = {
  functions: {
    "packages/core/src/import.ts": 83,
    "packages/core/src/inline/css.ts": 114,
    "packages/library/src/library.ts": 147,
    "packages/serializer/src/snapshot.ts": 85,
    "packages/server/src/api.ts": 142,
    "packages/server/ui/src/Viewer.tsx": 146,
  },
};

const fileLimit = (max) => ["error", { max }];
const functionLimit = (max) => ["error", { max, IIFEs: true }];

const mayImport = {
  serializer: [],
  core: ["serializer"],
  library: ["core"],
  server: ["core", "library"],
  cli: ["core", "library", "server"],
  extension: ["serializer", "core/portable"],
};

const byPackageName = (names) => `^@page-archiver/(${names.join("|")})(/|$)`;

function dynamicAndTypeImports(sources, message, kinds) {
  return sources.flatMap((source) => {
    const pattern = `/${source.replaceAll("/", "\\u002F")}/`;
    return kinds.map((kind) => ({ selector: kind(pattern), message }));
  });
}

const dynamic = [
  (pattern) => `ImportExpression > Literal[value=${pattern}]`,
  (pattern) => `ImportExpression > TemplateLiteral > TemplateElement[value.raw=${pattern}]`,
];
const typeQuery = (pattern) => `TSImportType Literal[value=${pattern}]`;

function importRules(name, allowed) {
  const others = Object.keys(mayImport).filter((other) => other !== name);
  const banned = others
    .filter((other) => !allowed.includes(other))
    .map((other) => (allowed.includes(`${other}/portable`) ? `${other}(?!/portable$)` : other));
  const sources = [byPackageName(banned), `^(\\./)*\\.\\./(.*/)?(${others.join("|")})(/|$)`];
  const message = `${name} may import only ${allowed.join(", ") || "no other package"}, and by package name`;
  return { sources, message, selectors: dynamicAndTypeImports(sources, message, [...dynamic, typeQuery]) };
}

function importLimits(name, allowed) {
  const { sources, message, selectors } = importRules(name, allowed);
  return {
    "no-restricted-imports": ["error", { patterns: sources.map((regex) => ({ regex, message })) }],
    "no-restricted-syntax": ["error", ...selectors],
  };
}

const testsMayAlsoUse = (allowed) => [...new Set([...allowed.filter((other) => other !== "core/portable"), "core"])];

function readerUiLimits() {
  const message = "the reader UI runs in a browser: only types from library and server";
  const typesOnly = [byPackageName(["library", "server"]), "^(\\./)*\\.\\./\\.\\./(.*/)?(src|dist)(/|$)"];
  const never = byPackageName(["core"]);
  return {
    "@typescript-eslint/no-restricted-imports": [
      "error",
      { patterns: [...typesOnly.map((regex) => ({ regex, message, allowTypeImports: true })), { regex: never, message }] },
    ],
    "no-restricted-syntax": [
      "error",
      ...importRules("server", mayImport.server).selectors,
      ...dynamicAndTypeImports([...typesOnly, never], message, dynamic),
      ...dynamicAndTypeImports([never], message, [typeQuery]),
    ],
    "@typescript-eslint/no-import-type-side-effects": "error",
  };
}

export default tseslint.config(
  {
    ignores: ["**/node_modules/", "**/dist/", "test-results/", "playwright-report/"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: { ...globals.node },
    },
  },
  {
    files: ["packages/serializer/src/**", "packages/extension/src/**", "packages/server/ui/src/**", "fixtures/pages/**"],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    files: ["packages/*/src/**", "packages/server/ui/src/**"],
    ignores: ["**/*.test.{ts,tsx}", "**/*.testkit.ts"],
    rules: { "max-lines": fileLimit(400), "max-lines-per-function": functionLimit(80) },
  },
  ...Object.entries(overLimit.functions).map(([file, max]) => ({ files: [file], rules: { "max-lines-per-function": functionLimit(max) } })),
  ...Object.entries(mayImport).map(([name, allowed]) => ({ files: [`packages/${name}/**`], rules: importLimits(name, allowed) })),
  ...Object.entries(mayImport).map(([name, allowed]) => ({
    files: [`packages/${name}/**/*.test.{ts,tsx}`, `packages/${name}/**/*.testkit.ts`],
    rules: importLimits(name, testsMayAlsoUse(allowed)),
  })),
  {
    files: ["packages/server/ui/**"],
    ignores: ["**/*.test.{ts,tsx}"],
    rules: readerUiLimits(),
  },
);
