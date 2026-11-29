/**
 * Where the suite is running, for the few tests that cannot run on every system and runtime CI
 * covers (Linux, Windows and macOS on Node.js, and Linux under Bun and Deno). Every test skipped
 * with these names its reason beside the skip, and the library itself is tested everywhere: what
 * is skipped starts a subprocess through a shim or tests this repository's own tooling.
 *
 * @module
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** Windows, where `node_modules/.bin/*` and `pnpm` are `.cmd` shims a subprocess call without a shell cannot start. */
export const ON_WINDOWS: boolean = process.platform === "win32";

/**
 * A mutation run: `vitest.mutation.config.ts` sets `NCPDP_MUTATION_RUN`. StrykerJS rewrites the files
 * under `src/` in its sandbox to switch mutants on, so a test that reads their text skips here; it
 * checks what the source says, and runs in `pnpm test` on every pull request.
 */
export const UNDER_MUTATION: boolean = process.env["NCPDP_MUTATION_RUN"] === "1";

/** Deno, whose `node` runs a `.ts` script itself rather than through the `tsx` loader. */
export const ON_DENO: boolean = "Deno" in globalThis;

/**
 * tsx's own command-line entry file, read from the `bin` field of its `package.json`.
 * `node_modules/.bin/tsx` is a shell script on Linux and macOS and a `.cmd` shim on Windows, which
 * Node cannot start without a shell; the entry file is JavaScript, which this Node starts on every
 * system.
 */
function tsxCli(): string {
  const manifestPath = createRequire(import.meta.url).resolve("tsx/package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { bin?: unknown };
  const bin = manifest.bin;
  const entry =
    typeof bin === "string"
      ? bin
      : typeof bin === "object" && bin !== null && "tsx" in bin
        ? bin.tsx
        : undefined;
  if (typeof entry !== "string") throw new Error(`${manifestPath} declares no tsx bin`);
  return join(dirname(manifestPath), entry);
}

/**
 * The command and arguments that run `args` under tsx: this Node, tsx's entry file, then `args`.
 * Pass them to `spawnSync` as they are, with no shell. Under Deno, where `process.execPath` is Deno
 * itself, it is the `.bin/tsx` shim, as before.
 *
 * @example
 * const [command, argv] = tsx(["scripts/check-changeset-bumps.ts"]);
 * spawnSync(command, argv, { encoding: "utf8" });
 */
export function tsx(args: readonly string[]): [string, string[]] {
  if (ON_DENO) return [join(process.cwd(), "node_modules", ".bin", "tsx"), [...args]];
  return [process.execPath, [tsxCli(), ...args]];
}
