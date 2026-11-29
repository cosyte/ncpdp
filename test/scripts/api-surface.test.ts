/**
 * The export-surface records under `release/` agree with a fresh build of the declarations, one
 * record per entry point, and the check names a drift without rewriting anything. The check is the
 * shared `cosyte-api-surface` bin from `@cosyte/script-utils`, which `pnpm api-surface` runs.
 *
 * The declarations are built by the real `tsup` with this repository's config into a throwaway
 * directory, so the test never reads a `dist/` left over from another run and never clobbers one.
 *
 * SECURITY: every subprocess call uses spawnSync with array args. No exec, no shell form.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ON_DENO } from "../_helpers/runtime.js";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
/** A build plus a check run are well over the suite's default timeout. */
const TIMEOUT = 180_000;

/** Each entry point, with the declarations it builds and the record that holds them. */
const ENTRIES = [
  { entry: "index", declarations: "index.d.ts", record: "public-api.json" },
  { entry: "script", declarations: "script/index.d.ts", record: "public-api-script.json" },
  { entry: "telecom", declarations: "telecom/index.d.ts", record: "public-api-telecom.json" },
  { entry: "common", declarations: "common/index.d.ts", record: "public-api-common.json" },
  { entry: "profiles", declarations: "profiles/index.d.ts", record: "public-api-profiles.json" },
  {
    entry: "arbitraries",
    declarations: "arbitraries/index.d.ts",
    record: "public-api-arbitraries.json",
  },
].map((e) => ({ ...e, record: join(REPO_ROOT, "release", e.record) }));

/**
 * The `tsup` that `pnpm build` runs, from `@cosyte/process`, which owns the build tool, read from
 * tsup's own `bin` field rather than a shell shim.
 */
function tsupBin(): string {
  const fromProcess = createRequire(
    createRequire(import.meta.url).resolve("@cosyte/process/package.json"),
  );
  const manifestPath = fromProcess.resolve("tsup/package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { bin?: { tsup?: string } };
  const entry = manifest.bin?.tsup;
  if (entry === undefined) throw new Error(`${manifestPath} declares no tsup bin`);
  return join(dirname(manifestPath), entry);
}

/**
 * The entry file of the `cosyte-api-surface` bin, read from the package's `bin` field rather than
 * from `node_modules/.bin`, whose shim Node cannot start on Windows.
 */
function apiSurfaceBin(): string {
  const root = dirname(createRequire(import.meta.url).resolve("@cosyte/script-utils"));
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    bin?: Record<string, string>;
  };
  const entry = manifest.bin?.["cosyte-api-surface"];
  if (entry === undefined) throw new Error(`${root} declares no cosyte-api-surface bin`);
  return join(root, entry);
}

/** Run the check for one entry point against the fresh build, with a record of its own choice. */
function check(
  entry: string,
  declarations: string,
  record: string,
): { status: number | null; output: string } {
  const r = spawnSync(
    process.execPath,
    [
      apiSurfaceBin(),
      "--entry",
      entry,
      "--declarations",
      join(out, declarations),
      "--inventory",
      record,
    ],
    { cwd: REPO_ROOT, encoding: "utf8", timeout: TIMEOUT },
  );
  return { status: r.status, output: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

let out: string;

// Skipped under Deno, where `process.execPath` is Deno rather than the Node the bin is written
// for. The records describe the same declarations on every system, and this runs on Linux,
// Windows and macOS under Node.js.
describe.skipIf(ON_DENO)("the export-surface records", () => {
  beforeAll(() => {
    out = mkdtempSync(join(tmpdir(), "api-surface-"));
    const build = spawnSync(process.execPath, [tsupBin(), "--out-dir", out], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: TIMEOUT,
    });
    expect(build.status, `${build.stdout ?? ""}${build.stderr ?? ""}`).toBe(0);
  }, TIMEOUT);

  afterAll(() => {
    rmSync(out, { recursive: true, force: true });
  });

  for (const { entry, declarations, record } of ENTRIES) {
    it(`match a fresh build of the ${entry} entry point`, { timeout: TIMEOUT }, () => {
      const r = check(entry, declarations, record);
      expect(r.status, r.output).toBe(0);
    });
  }

  it("NEGATIVE CONTROL: name a drift and rewrite nothing", { timeout: TIMEOUT }, () => {
    const first = ENTRIES[0];
    if (first === undefined) throw new Error("no entry point to check");
    const { entry, declarations, record } = first;
    const parsed = JSON.parse(readFileSync(record, "utf8")) as {
      exports: { name: string }[];
      exportCount: number;
    };
    const [dropped, ...kept] = parsed.exports;
    const copy = join(out, "drifted.json");
    const drifted = `${JSON.stringify({ ...parsed, exports: kept, exportCount: kept.length }, null, 2)}\n`;
    writeFileSync(copy, drifted);
    const r = check(entry, declarations, copy);
    expect(r.status, r.output).toBe(1);
    expect(r.output).toContain(`added:   ${dropped?.name ?? ""}`);
    expect(readFileSync(copy, "utf8")).toBe(drifted);
  });
});
