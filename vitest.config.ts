import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (pkg: string) => fileURLToPath(new URL(`./packages/${pkg}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@page-archiver/core/portable": fileURLToPath(new URL("./packages/core/src/portable.ts", import.meta.url)),
      "@page-archiver/core": src("core"),
      "@page-archiver/library": src("library"),
      "@page-archiver/serializer": src("serializer"),
      "@page-archiver/server": src("server"),
    },
  },
  test: {
    include: ["packages/*/src/**/*.test.ts", "packages/server/ui/src/**/*.test.ts", "fixtures/**/*.test.ts", "test/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", "test/e2e/**/*.spec.ts"],
    environmentOptions: {
      happyDOM: {
        url: "http://site.test/page.html",
        settings: {
          disableCSSFileLoading: true,
          disableJavaScriptFileLoading: true,
          disableIframePageLoading: true,
          handleDisabledFileLoadingAsSuccess: true,
        },
      },
    },
  },
});
