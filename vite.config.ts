import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { sentryVitePlugin } from "@sentry/vite-plugin";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import type { Plugin } from "vite";

/**
 * Emit lerc-wasm.wasm into dist/assets/ at build time.
 *
 * The `lerc` package resolves its WASM file via `new URL("lerc-wasm.wasm",
 * import.meta.url)` at runtime. After bundling, import.meta.url points to the
 * JS bundle in /assets/, so the browser requests /assets/lerc-wasm.wasm.
 * Vite's static-asset transformation of new URL(…) only fires in project
 * source, not inside node_modules, so the file is never copied during build.
 * This plugin emits it explicitly so LERC-compressed COGs decode correctly.
 */
function lercWasmPlugin(): Plugin {
  return {
    name: "lerc-wasm",
    apply: "build",
    generateBundle() {
      // Resolve via the package name, not a node_modules path literal: the
      // config file's own location varies (repo root when Vite loads it
      // natively, .vite-temp/ when it gets bundled), and
      // node_modules/@developmentseed/geotiff is usually a symlink into the
      // package manager's store — `lerc` is only visible next to the real
      // location, which require.resolve returns.
      const configRequire = createRequire(import.meta.url);
      const geotiffRequire = createRequire(
        configRequire.resolve("@developmentseed/geotiff"),
      );
      const lercMain = geotiffRequire.resolve("lerc");
      const lercWasmPath = path.join(path.dirname(lercMain), "lerc-wasm.wasm");
      this.emitFile({
        type: "asset",
        fileName: "assets/lerc-wasm.wasm",
        source: fs.readFileSync(lercWasmPath),
      });
    },
  };
}

/**
 * Content-derived debug ID, computed exactly like the one @sentry/vite-plugin
 * injects into chunks (SHA-256 of the code, formatted as a v4 UUID), so IDs
 * are stable across identical builds.
 */
function stringToUUID(str: string): string {
  const hash = createHash("sha256").update(str).digest("hex");
  const variant = ["8", "9", "a", "b"][hash.charCodeAt(16) % 4];
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/** The exact snippet @sentry/vite-plugin injects, so scripts we tag ourselves
 * carry the same `sentry-dbid-<uuid>` marker the upload step looks for and
 * register with the Sentry SDK's `_sentryDebugIds` the same way. */
function debugIdSnippet(debugId: string): string {
  return `!function(){try{var e="undefined"!=typeof window?window:"undefined"!=typeof global?global:"undefined"!=typeof globalThis?globalThis:"undefined"!=typeof self?self:{};var n=(new e.Error).stack;n&&(e._sentryDebugIds=e._sentryDebugIds||{},e._sentryDebugIds[n]="${debugId}",e._sentryDebugIdIdentifier="sentry-dbid-${debugId}");}catch(e){}}();`;
}

function hasDebugId(code: string): boolean {
  return (
    code.includes("_sentryDebugIdIdentifier") || code.includes("//# debugId=")
  );
}

const JS_FILE = /\.[cm]?js$/;
// Trailing sourceMappingURL comment — file reference or inline `data:` map.
const JS_SOURCEMAP_COMMENT = /\s*\/\/[#@]\s*sourceMappingURL=[^\n]*\s*$/;
const CSS_SOURCEMAP_COMMENT = /\s*\/\*[#@]\s*sourceMappingURL=[\s\S]*?\*\/\s*$/;

function stripJsSourceMapComment(code: string): string {
  let out = code;
  while (JS_SOURCEMAP_COMMENT.test(out)) {
    out = out.replace(JS_SOURCEMAP_COMMENT, "");
  }
  return out;
}

async function removeMapFiles(dir: string): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return; // No output directory — nothing to clean.
  }
  await Promise.all(
    entries.map(async (entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await removeMapFiles(full);
      else if (entry.name.endsWith(".map")) {
        await fs.promises.rm(full, { force: true });
      }
    }),
  );
}

/**
 * Keep published build output free of source-map data while still letting
 * Sentry pair every script with its map:
 *
 * 1. Strips the `//# sourceMappingURL=` comment from every emitted script and
 *    stylesheet. The maps themselves are deleted after upload (see
 *    `filesToDeleteAfterUpload` below), so the comments would point at files
 *    the site doesn't serve. Stripping here — in memory, before anything is
 *    written — keeps dist clean even when the build fails later, and the
 *    upload step still finds each map via the `<script>.map` convention.
 * 2. Injects Sentry's debug-ID snippet into scripts the sentry plugin can't
 *    see: Vite builds workers in a nested bundler pass and emits them as
 *    assets, so they never pass through the sentry plugin's renderChunk and
 *    would otherwise reach Sentry without a debug ID — their maps couldn't
 *    be matched to them. The ID is content-derived, so output stays
 *    byte-identical between builds with and without SENTRY_AUTH_TOKEN.
 * 3. Sweeps any leftover .map files out of dist after the build as a
 *    belt-and-braces complement to the sentry plugin's own deletion.
 */
function sourceMapHygienePlugin(): Plugin {
  let outDir = path.resolve("dist");
  return {
    name: "cog-viewer-sourcemap-hygiene",
    apply: "build",
    enforce: "post",
    configResolved(config) {
      outDir = config.build.outDir;
    },
    generateBundle(_options, bundle) {
      for (const entry of Object.values(bundle)) {
        const fileName = entry.fileName;
        if (JS_FILE.test(fileName)) {
          let code = entry.type === "chunk" ? entry.code : String(entry.source);
          code = stripJsSourceMapComment(code);
          if (!hasDebugId(code)) {
            code += `\n${debugIdSnippet(stringToUUID(code))}`;
          }
          if (entry.type === "chunk") entry.code = code;
          else entry.source = code;
        } else if (entry.type === "asset" && fileName.endsWith(".css")) {
          entry.source = String(entry.source).replace(
            CSS_SOURCEMAP_COMMENT,
            "",
          );
        }
      }
    },
    async closeBundle() {
      await removeMapFiles(outDir);
    },
  };
}

// The Sentry plugin runs on every build, not just CI: it injects the same
// deterministic debug IDs and deletes the emitted .map files from dist either
// way, so a local `pnpm build` produces byte-identical output to a CI build
// with a token. Only the upload is gated on SENTRY_AUTH_TOKEN — without one
// the plugin skips it (and stays silent rather than warning every build).
// Upload failures must fail the build: a deploy whose stack traces can't be
// de-minified should never go out. `apply: "build"` keeps dev and test runs
// exactly as they were — the plugin does nothing there anyway.
const sentryPlugins = sentryVitePlugin({
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken: process.env.SENTRY_AUTH_TOKEN,
  telemetry: false,
  silent: !process.env.SENTRY_AUTH_TOKEN,
  release: { name: process.env.VITE_SENTRY_RELEASE },
  sourcemaps: { filesToDeleteAfterUpload: ["./dist/**/*.map"] },
  errorHandler(error) {
    throw error;
  },
}).map((plugin) => ({ ...plugin, apply: "build" }) as Plugin);

export default defineConfig({
  // GitHub Pages serves this repo under /cog-viewer/, so deploy.yml sets
  // BASE_PATH. Every other host — dev server, `vite preview`, Cloudflare Pages
  // PR previews — serves from the root.
  base: process.env.BASE_PATH ?? "/",
  // Emit source maps so Sentry can de-minify production stack traces. They
  // never reach the published site: the sentry plugin deletes them from dist
  // after upload, and sourceMapHygienePlugin strips the sourceMappingURL
  // comments pointing at them (see both above).
  build: { sourcemap: true },
  plugins: [
    react(),
    lercWasmPlugin(),
    sourceMapHygienePlugin(),
    ...sentryPlugins,
  ],
  worker: { format: "es" },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test-setup.ts"],
    exclude: ["e2e/**", "node_modules/**"],
  },
});
