#!/usr/bin/env tsx
/**
 * `pnpm phi-scan`: the shared PHI-scan engine from `@cosyte/script-utils`, with this package's
 * NCPDP field detectors (`scripts/phi-detectors.ts`).
 *
 * The engine walks the scan roots and unions them with the bytes git carries, refuses any entry
 * it cannot read, checks every file against `scripts/phi-allow-list.txt`, and reports a place and
 * a rule for each finding, never the matched text.
 *
 *   pnpm phi-scan                         the whole corpus under the scan roots
 *   pnpm phi-scan --staged                the staged files (the pre-commit hook)
 *   pnpm phi-scan <path>...               the named files
 *   --allow-fixture <path>                withdraw one path, logged in phi-scan-overrides.md
 *
 * Exit codes: 0 clean, 1 hits, 2 the scan cannot account for something.
 */

import { runPhiScan } from "@cosyte/script-utils/phi-scan";

import { NCPDP_DETECTOR } from "./phi-detectors.js";

/** `src/`, `test/` and `scripts/`: every tracked tree that holds code or fixtures. */
const SCAN_ROOTS: readonly string[] = ["src", "test", "scripts"];

process.exitCode = runPhiScan({
  exitCodes: { clean: 0, hits: 1, refuse: 2 },
  scanRoots: SCAN_ROOTS,
  isStagedReadable: (rel) =>
    !rel.toLowerCase().endsWith(".md") &&
    SCAN_ROOTS.some((root) => rel === root || rel.startsWith(`${root}/`)),
  detectors: [NCPDP_DETECTOR],
});
