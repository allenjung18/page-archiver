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
  library: ["serializer", "core"],
  server: ["serializer", "core", "library"],
  cli: ["serializer", "core", "library", "server"],
  extension: ["serializer", "core/portable"],
};

function importLimits(name, allowed) {
  const others = Object.keys(mayImport).filter((other) => other !== name && !allowed.includes(other));
  const byName = others.map((other) => (allowed.includes(`${other}/portable`) ? `${other}(?!/portable$)` : other));
  const sources = [`^@page-archiver/(${byName.join("|")})(/|$)`, `^(\\./)*\\.\\./(.*/)?(${others.join("|")})(/|$)`];
  const message = `${name} may import only: ${allowed.join(", ") || "no other package"}`;
  const selectors = sources.flatMap((source) => {
    const pattern = `/${source.replaceAll("/", "\\u002F")}/`;
    return [
      `ImportExpression > Literal[value=${pattern}]`,
      `ImportExpression > TemplateLiteral > TemplateElement[value.raw=${pattern}]`,
      `TSImportType Literal[value=${pattern}]`,
    ];
  });
  return {
    "no-restricted-imports": ["error", { patterns: sources.map((regex) => ({ regex, message })) }],
    "no-restricted-syntax": ["error", ...selectors.map((selector) => ({ selector, message }))],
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
  {
    files: ["packages/extension/src/save.test.ts"],
    rules: importLimits("extension", ["serializer", "core"]),
  },
);
