import { readFileSync } from "node:fs";

import { FLOOR_FILE, parseFloor } from "@cosyte/script-utils/ratchet";
import { cosyteVitest } from "@cosyte/vitest-config";

/**
 * The coverage floor, read from `quality-floor.json`, the one place the numbers are written.
 * `parseFloor` refuses a file with an unknown key or a value that is not a score, and a missing
 * metric throws here, so a broken floor file stops the run instead of gating nothing.
 */
function readCoverageFloor(): {
  lines: number;
  branches: number;
  functions: number;
  statements: number;
} {
  const floor = parseFloor(JSON.parse(readFileSync(new URL(FLOOR_FILE, import.meta.url), "utf8")));
  const coverage = floor.packages["."]?.coverage;
  const metric = (name: "lines" | "branches" | "functions" | "statements"): number => {
    const value = coverage?.[name];
    if (value === undefined) throw new Error(`${FLOOR_FILE} sets no coverage floor for ${name}`);
    return value;
  };
  return {
    lines: metric("lines"),
    branches: metric("branches"),
    functions: metric("functions"),
    statements: metric("statements"),
  };
}

/** The floor every metric is gated at, across the package and in each `src/` directory. */
const FLOOR = readCoverageFloor();

/**
 * Vitest config for @cosyte/ncpdp from the shared @cosyte/vitest-config standard.
 *
 * Coverage is gated at the floor in `quality-floor.json` for lines, branches, functions and
 * statements, across the whole package and in each `src/` directory listed in `coverageDirs`
 * (barrels excepted, per the shared standard). A floor only ever rises, through
 * `pnpm quality:raise`: a line that truly cannot be reached carries an inline `v8 ignore` comment
 * naming its reason, never a lowered number. Add a new `src/` directory to both `coverageDirs` and
 * the thresholds below when it lands.
 *
 * THE `include` BELOW IS THE SOLE SELECTOR FOR EVERY TEST CI RUNS, and it is guarded.
 * `@cosyte/vitest-config` supplies no `include` of its own and spreads this `test` block last, so
 * narrowing this line (or adding an `exclude`, or a `projects` split) silently drops whole suites
 * while every required check stays green. Coverage cannot backstop it: coverage is measured over
 * `src/**` only, so dropping the PHI-scanner suite or the `test/property` fuzz layer costs no
 * coverage percent at all.
 *
 * `pnpm check:test-selection` is the gate. It asks vitest which files this config actually resolves
 * to and reds if a tracked test file in its subject is not among them, so a narrowing here fails a
 * required check rather than passing quietly. Widen this glob freely; narrowing it is the thing to
 * think twice about, and the gate will make you. Note the scope: only `test/property` and the PHI
 * suite are watched by a name-independent rule, so a suite renamed out of the `.test.`/`.spec.`
 * shape is invisible to it. Narrowing this glob is caught either way.
 */
export default cosyteVitest({
  coverageDirs: ["common", "script", "telecom", "profiles", "arbitraries"],
  coverageThresholds: {
    ...FLOOR,
    "src/common/**": FLOOR,
    "src/script/**": FLOOR,
    "src/telecom/**": FLOOR,
    "src/profiles/**": FLOOR,
    "src/arbitraries/**": FLOOR,
  },
  test: {
    globals: false,
    environment: "node",
    include: ["test/**/*.test.ts", "src/**/*.test.ts"],
    testTimeout: 10_000,
    hookTimeout: 10_000,
  },
});
