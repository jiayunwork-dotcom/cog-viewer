import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Regression tests for the production build's source-map pipeline.
 *
 * The published site (dist/) must never contain source maps, `sourceMappingURL`
 * comments, or inline maps — yet a CI build with SENTRY_AUTH_TOKEN must upload
 * every script's map (including the image-decode worker's, which Vite emits as
 * an asset from a nested bundler pass) to Sentry in a single debug-ID batch,
 * and the two builds must produce byte-identical dist output.
 *
 * These tests run real `vite build` invocations against a stub of the Sentry
 * API. Each build takes a few seconds; they run sequentially because they
 * share ./dist.
 */

const rootDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const distDir = path.join(rootDir, "dist");
const require = createRequire(import.meta.url);
const viteBin = path.join(
  path.dirname(require.resolve("vite/package.json")),
  "bin",
  "vite.js",
);

const BUILD_TIMEOUT = 180_000;
const RELEASE = "test-release-000";
const ORG = "test-org";
const PROJECT = "test-project";

// ---------------------------------------------------------------------------
// Sentry API stub
// ---------------------------------------------------------------------------

interface RecordedRequest {
  method: string;
  url: string;
  body: Buffer;
}

/**
 * Minimal stand-in for the Sentry ingest API, speaking just enough of the
 * release/artifact-bundle protocol for `sentry-cli` (via @sentry/vite-plugin)
 * to complete a debug-ID source-map upload.
 */
class SentryStub {
  requests: RecordedRequest[] = [];
  failAll = false;
  private server: Server | null = null;
  private port = 0;

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        this.requests.push({
          method: req.method ?? "",
          url: req.url ?? "",
          body,
        });
        const url = req.url ?? "";
        if (this.failAll) {
          res.statusCode = 500;
          res.end(JSON.stringify({ detail: "stub failure" }));
          return;
        }
        res.setHeader("content-type", "application/json");
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
        } catch {
          /* multipart or empty */
        }
        if (url.includes("/chunk-upload/") && req.method === "GET") {
          res.end(
            JSON.stringify({
              url: `http://127.0.0.1:${this.port}`,
              chunkSize: 8 * 1024 * 1024,
              chunksPerRequest: 64,
              maxFileSize: 2 * 1024 * 1024 * 1024,
              maxRequestSize: 32 * 1024 * 1024,
              concurrency: 4,
              hashAlgorithm: "sha1",
              compression: ["gzip"],
              accept: ["debug_ids", "artifact_bundles", "release_files"],
            }),
          );
        } else if (url.includes("/artifactbundle/assemble/")) {
          res.end(JSON.stringify({ state: "created", missingChunks: [] }));
        } else if (
          url.includes("/releases/") &&
          (req.method === "POST" || req.method === "PUT")
        ) {
          // Release create/finalize: echo a realistic release object back —
          // sentry-cli parses `version` and `dateCreated` strictly.
          const version =
            (typeof parsed?.version === "string" && parsed.version) ||
            decodeURIComponent(
              url.match(/\/releases\/([^/]+)\/?$/)?.[1] ?? "unknown",
            );
          res.end(
            JSON.stringify({
              version,
              ref: null,
              url: null,
              dateReleased: null,
              dateCreated: "2026-01-01T00:00:00.000000Z",
              data: {},
              newGroups: 0,
              owner: null,
              commitCount: 0,
              lastCommit: null,
              deployCount: 0,
              lastDeploy: null,
              authors: [],
              projects: [{ id: 1, name: PROJECT, slug: PROJECT, platform: null }],
              firstEvent: null,
              lastEvent: null,
            }),
          );
        } else if (url.includes("/repos/")) {
          res.end(JSON.stringify([]));
        } else {
          res.end(JSON.stringify({}));
        }
      });
    });
    await new Promise<void>((resolve) => {
      this.server?.listen(0, "127.0.0.1", () => resolve());
    });
    const address = this.server?.address();
    if (!address || typeof address === "string") {
      throw new Error("stub server has no port");
    }
    this.port = address.port;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  reset(): void {
    this.requests = [];
    this.failAll = false;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// ---------------------------------------------------------------------------
// Build runner
// ---------------------------------------------------------------------------

interface BuildOptions {
  token?: string;
  basePath?: string;
  preparedDir?: string;
}

function runBuild(
  stubUrl: string,
  opts: BuildOptions,
): Promise<{ code: number; output: string }> {
  // Start from a scrubbed environment: Sentry/BASE_PATH variables set by the
  // caller's shell must not leak into the hermetic test builds.
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("SENTRY_") ||
      key.startsWith("VITE_SENTRY_") ||
      key === "BASE_PATH"
    ) {
      delete env[key];
    }
  }
  env.NODE_ENV = "production";
  env.SENTRY_ORG = ORG;
  env.SENTRY_PROJECT = PROJECT;
  env.SENTRY_URL = stubUrl;
  env.VITE_SENTRY_RELEASE = RELEASE;
  if (opts.basePath !== undefined) env.BASE_PATH = opts.basePath;
  if (opts.token !== undefined) env.SENTRY_AUTH_TOKEN = opts.token;
  if (opts.preparedDir !== undefined) {
    env.SENTRY_TEST_OVERRIDE_TEMP_DIR = opts.preparedDir;
  }
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [viteBin, "build"],
      { cwd: rootDir, env, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") {
          reject(error);
          return;
        }
        resolve({
          code: typeof error?.code === "number" ? error.code : 0,
          output: `${stdout}\n${stderr}`,
        });
      },
    );
  });
}

// ---------------------------------------------------------------------------
// dist inspection helpers
// ---------------------------------------------------------------------------

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function hashDist(): Map<string, string> {
  const hashes = new Map<string, string>();
  for (const file of walkFiles(distDir)) {
    const rel = path.relative(distDir, file);
    const digest = crypto
      .createHash("sha256")
      .update(fs.readFileSync(file))
      .digest("hex");
    hashes.set(rel, digest);
  }
  return hashes;
}

function listDistJs(): string[] {
  return walkFiles(distDir).filter((f) => f.endsWith(".js"));
}

function extractDebugId(file: string): string {
  const code = fs.readFileSync(file, "utf8");
  const ids = new Set(code.match(/sentry-dbid-([0-9a-f-]{36})/g));
  expect(
    ids.size,
    `${path.basename(file)} should carry exactly one debug ID`,
  ).toBe(1);
  return [...ids][0].replace("sentry-dbid-", "");
}

/** The published site must be free of map files, map references, and inline
 * maps, and every site-internal URL the page points at must exist in dist. */
function expectCleanDist(basePath: string): void {
  const files = walkFiles(distDir);
  expect(files.some((f) => f.endsWith("index.html"))).toBe(true);
  // Deliverables: scripts, styles, the image-decode worker, and WASM.
  expect(files.some((f) => f.endsWith(".js"))).toBe(true);
  expect(files.some((f) => f.endsWith(".css"))).toBe(true);
  expect(
    files.some((f) => /worker-[^/]+\.js$/.test(f)),
    "image-decode worker entry missing from dist",
  ).toBe(true);
  expect(files.some((f) => f.endsWith(".wasm"))).toBe(true);

  for (const file of files) {
    expect(path.basename(file)).not.toMatch(/\.map$/);
    const content = fs.readFileSync(file);
    expect(
      content.includes("sourceMappingURL"),
      `${path.basename(file)} references a source map`,
    ).toBe(false);
    expect(
      content.includes("data:application/json;base64"),
      `${path.basename(file)} embeds an inline map`,
    ).toBe(false);
  }

  const html = fs.readFileSync(path.join(distDir, "index.html"), "utf8");
  for (const match of html.matchAll(/(?:src|href)="(\/[^"]*)"/g)) {
    const urlPath = match[1];
    expect(
      urlPath.startsWith(basePath),
      `${urlPath} not under base ${basePath}`,
    ).toBe(true);
    const rel = urlPath.slice(basePath.length);
    expect(
      fs.existsSync(path.join(distDir, rel)),
      `index.html references ${urlPath}, missing from dist`,
    ).toBe(true);
  }
}

// ---------------------------------------------------------------------------
// Source-map decoding (minimal VLQ mappings reader)
// ---------------------------------------------------------------------------

const B64_CHARS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_VALUES = new Map([...B64_CHARS].map((c, i) => [c, i]));

function decodeVlq(input: string, start: number): [number, number] {
  let result = 0;
  let shift = 0;
  let pos = start;
  for (;;) {
    const digit = B64_VALUES.get(input[pos]);
    if (digit === undefined) throw new Error("invalid VLQ digit");
    pos += 1;
    result |= (digit & 31) << shift;
    if ((digit & 32) === 0) break;
    shift += 5;
  }
  const negative = result & 1;
  result >>= 1;
  return [negative ? -result : result, pos];
}

interface RawSourceMap {
  sources: string[];
  mappings: string;
  debug_id?: string;
}

function resolvePosition(
  map: RawSourceMap,
  targetLine: number,
  targetCol: number,
): { source: string; line: number; column: number } | null {
  let src = 0;
  let srcLine = 0;
  let srcCol = 0;
  const lines = map.mappings.split(";");
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    let genCol = 0;
    let pos = 0;
    let best: [number, number, number] | null = null;
    while (pos < line.length) {
      if (line[pos] === ",") {
        pos += 1;
        continue;
      }
      let value: number;
      [value, pos] = decodeVlq(line, pos);
      genCol += value;
      [value, pos] = decodeVlq(line, pos);
      src += value;
      [value, pos] = decodeVlq(line, pos);
      srcLine += value;
      [value, pos] = decodeVlq(line, pos);
      srcCol += value;
      if (pos < line.length && line[pos] !== ",") {
        [, pos] = decodeVlq(line, pos); // optional name index
      }
      if (li === targetLine && genCol <= targetCol) {
        best = [src, srcLine, srcCol];
      }
    }
    if (li === targetLine) {
      return best === null
        ? null
        : { source: map.sources[best[0]], line: best[1], column: best[2] };
    }
  }
  return null;
}

function indexToLineColumn(code: string, index: number): [number, number] {
  const line = code.slice(0, index).split("\n").length - 1;
  const column = index - (code.lastIndexOf("\n", index - 1) + 1);
  return [line, column];
}

/** Uploaded maps rewrite `sources` relative to the repo's parent directory;
 * anchor them back at the project root to read the real source file. */
function sourcePathOnDisk(source: string): string {
  return path.join(rootDir, source.replace(/^(\.\.?\/)+/, ""));
}

// ---------------------------------------------------------------------------
// Upload-batch assertions
// ---------------------------------------------------------------------------

function readPreparedBatch(preparedDir: string): {
  jsByDebugId: Map<string, string>;
  mapsByDebugId: Map<string, RawSourceMap>;
} {
  const jsByDebugId = new Map<string, string>();
  const mapsByDebugId = new Map<string, RawSourceMap>();
  for (const name of fs.readdirSync(preparedDir)) {
    const full = path.join(preparedDir, name);
    if (name.endsWith(".js.map")) {
      // "<debugId>-<index>.js.map" — strip the extension and the chunk index.
      const stem = name.slice(0, name.indexOf(".js.map"));
      const debugId = stem.slice(0, stem.lastIndexOf("-"));
      const map = JSON.parse(
        fs.readFileSync(full, "utf8"),
      ) as RawSourceMap & { debugId?: string };
      expect(map.debug_id, `${name}: map carries its bundle's debug ID`).toBe(
        debugId,
      );
      expect(mapsByDebugId.has(debugId)).toBe(false);
      mapsByDebugId.set(debugId, map);
    } else if (name.endsWith(".js")) {
      const debugId = name.slice(0, name.lastIndexOf("-"));
      expect(
        jsByDebugId.has(debugId),
        `duplicate uploaded script for debug ID ${debugId}`,
      ).toBe(false);
      jsByDebugId.set(debugId, fs.readFileSync(full, "utf8"));
    }
  }
  return { jsByDebugId, mapsByDebugId };
}

/** Find a dist script by file-name pattern and locate its uploaded map. */
function uploadedMapFor(
  filePattern: RegExp,
  mapsByDebugId: Map<string, RawSourceMap>,
): { file: string; code: string; map: RawSourceMap } {
  const file = listDistJs().find((f) => filePattern.test(f));
  expect(file, `dist script matching ${filePattern}`).toBeDefined();
  const debugId = extractDebugId(file as string);
  const map = mapsByDebugId.get(debugId);
  expect(
    map,
    `no uploaded source map for ${path.basename(file as string)}`,
  ).toBeDefined();
  return {
    file: file as string,
    code: fs.readFileSync(file as string, "utf8"),
    map: map as RawSourceMap,
  };
}

/** Resolve `needle`'s generated position through the uploaded map and check
 * it lands on the expected source file, on a line holding the same code. */
function expectResolvesToSource(
  filePattern: RegExp,
  needle: string,
  mapsByDebugId: Map<string, RawSourceMap>,
  expectedSourceTail: string,
  expectedLineToken: string,
): void {
  const { code, map } = uploadedMapFor(filePattern, mapsByDebugId);
  const index = code.indexOf(needle);
  expect(index, `"${needle}" present in built output`).toBeGreaterThanOrEqual(
    0,
  );
  const [line, column] = indexToLineColumn(code, index);
  const resolved = resolvePosition(map, line, column);
  expect(resolved, `mapping for "${needle}"`).not.toBeNull();
  expect(resolved?.source.endsWith(expectedSourceTail)).toBe(true);
  const sourceLines = fs
    .readFileSync(sourcePathOnDisk(resolved?.source ?? ""), "utf8")
    .split("\n");
  expect(sourceLines[resolved?.line ?? -1]).toContain(expectedLineToken);
}

function expectCompleteUploadBatch(preparedDir: string): void {
  const { jsByDebugId, mapsByDebugId } = readPreparedBatch(preparedDir);
  const distJs = listDistJs();
  const seenDebugIds = new Set<string>();
  for (const file of distJs) {
    const debugId = extractDebugId(file);
    expect(
      seenDebugIds.has(debugId),
      `debug ID ${debugId} shared by two dist scripts`,
    ).toBe(false);
    seenDebugIds.add(debugId);
    // Every published script is in the upload batch, exactly once.
    expect(
      jsByDebugId.has(debugId),
      `${path.basename(file)} missing from Sentry upload`,
    ).toBe(true);
    if (!mapsByDebugId.has(debugId)) {
      // Only scripts without mappable positions (tiny re-export shims) may
      // legitimately have no map.
      expect(
        fs.statSync(file).size,
        `${path.basename(file)} has no uploaded map but is not a shim`,
      ).toBeLessThan(2048);
    }
  }
  // The batch covers the homepage entry, the image-decode worker entry, and
  // every mappable chunk both load — nothing uploaded is foreign to dist.
  expect(jsByDebugId.size).toBe(distJs.length);
  for (const file of distJs) {
    const debugId = extractDebugId(file);
    if (/[/\\](index|worker)-[^/\\]+\.js$/.test(file)) {
      expect(
        mapsByDebugId.has(debugId),
        `entry ${path.basename(file)} has no uploaded map`,
      ).toBe(true);
    }
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const stub = new SentryStub();

beforeAll(async () => {
  await stub.start();
});

afterAll(async () => {
  await stub.stop();
});

describe.each([
  [undefined, "/"],
  ["/cog-viewer/", "/cog-viewer/"],
] as const)("build with BASE_PATH=%s", (basePath, expectedBase) => {
  let noTokenHashes: Map<string, string>;

  it(
    "without a token: clean dist, upload skipped",
    { timeout: BUILD_TIMEOUT },
    async () => {
      stub.reset();
      const result = await runBuild(stub.url, { basePath });
      expect(result.code, result.output).toBe(0);
      expectCleanDist(expectedBase);
      noTokenHashes = hashDist();
      expect(
        stub.requests,
        "no Sentry requests without SENTRY_AUTH_TOKEN",
      ).toHaveLength(0);
    },
  );

  it(
    "with a token: byte-identical dist, one complete upload batch",
    { timeout: BUILD_TIMEOUT },
    async () => {
      stub.reset();
      const preparedDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "sentry-upload-"),
      );
      const result = await runBuild(stub.url, {
        token: "test-token",
        basePath,
        preparedDir,
      });
      expect(result.code, result.output).toBe(0);
      expectCleanDist(expectedBase);

      // Same source, same config, only SENTRY_AUTH_TOKEN added → identical
      // public file names and bytes.
      const tokenHashes = hashDist();
      expect(tokenHashes.size).toBe(noTokenHashes.size);
      for (const [rel, hash] of noTokenHashes) {
        expect(tokenHashes.get(rel), `${rel} differs between builds`).toBe(
          hash,
        );
      }

      // The upload went out as a single artifact-bundle batch for the release.
      const assembleCalls = stub.requests.filter((r) =>
        r.url.includes("/artifactbundle/assemble/"),
      );
      expect(assembleCalls).toHaveLength(1);
      const assembleBody = JSON.parse(
        assembleCalls[0].body.toString("utf8"),
      ) as { version?: string; projects?: string[] };
      expect(assembleBody.version).toBe(RELEASE);
      expect(assembleBody.projects).toContain(PROJECT);

      // Homepage entry, image-decode worker entry, and all mappable chunks
      // are in the batch, each debug ID pairing to exactly one map.
      expectCompleteUploadBatch(preparedDir);

      // A locatable position resolves through the uploaded map to the same
      // source file and line as the original code.
      expectResolvesToSource(
        /[/\\]index-[^/\\]+\.js$/,
        "not found$/i",
        mapsOf(preparedDir),
        "src/render/tile-loader.ts",
        "tile at \\(",
      );
      expectResolvesToSource(
        /[/\\]worker-[^/\\]+\.js$/,
        "addEventListener",
        mapsOf(preparedDir),
        "geotiff/dist/pool/worker.js",
        "addEventListener",
      );
    },
  );

  it(
    "fails the build when the upload endpoint errors",
    { timeout: BUILD_TIMEOUT },
    async () => {
      stub.reset();
      stub.failAll = true;
      const result = await runBuild(stub.url, {
        token: "test-token",
        basePath,
      });
      expect(result.code, result.output).not.toBe(0);
      // Even after a failed upload, dist carries no map data or references.
      expectCleanDist(expectedBase);
    },
  );
});

/** Read just the maps of a prepared upload batch (for position checks). */
function mapsOf(preparedDir: string): Map<string, RawSourceMap> {
  return readPreparedBatch(preparedDir).mapsByDebugId;
}
