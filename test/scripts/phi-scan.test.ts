/**
 * Unit tests for scripts/phi-scan.ts: the NCPDP PHI commit-gate.
 *
 * NCPDP is two wire formats, so the suite proves the scanner CATCHES real-looking
 * PHI (a weak scanner is worse than none) and PASSES genuinely synthetic,
 * allow-listed fixtures for BOTH:
 *   SCRIPT (XML):   patient name, prescriber name, DOB, SSN/member id, address,
 *                   phone, namespace-prefixed + mixed-case tags, mis-extensioned
 *                   XML, and the "written date is not a DOB" negative.
 *   Telecom:        patient name (CA/CB), DOB (C4), cardholder id (C2), patient id
 *                   (CY), address (CM), phone (CQ), a corrupt Segment-ID that must
 *                   NOT bypass field-id detection, and the routing-header negative.
 *   Cross-cutting:  dashed SSN + non-test email; the committed corpus is clean; the
 *                   --allow-fixture override-log gate; and the EXTENSION
 *                   DIFFERENTIAL, which asserts that byte-identical content gets an
 *                   identical verdict at every extension, because the file name
 *                   used to decide whether a message was structurally read at all.
 *
 * Most violator fixtures are written to a throwaway temp dir so they never pollute
 * the committed corpus that `pnpm phi-scan` sweeps. The scanner is invoked via
 * spawnSync (array args, no shell) so the full CLI path (argv parse, exit code,
 * stderr) is exercised.
 *
 * The override-gate and scan-root suites are the exception and MUST seed inside the
 * repo: a violator in an OS temp dir is never enumerated by an all-mode scan, so
 * overriding it proves nothing, which is precisely how the previous version of this
 * file certified a bug it could not observe. Seeded files are removed in a
 * `finally`, in directories no other module `readdirSync`s (see the seed constants).
 * Two consequences worth knowing: a hard kill mid-run leaves a `zz-phi-scan-seed-*`
 * file behind, which reds the next scan loudly rather than silently; and this file
 * (like the override-log mutation it already did) is not safe to run concurrently
 * against the same checkout. CI gives each job its own.
 *
 * Staged-mode tests never touch THIS repo's git index. They build a throwaway git
 * repo in a temp dir and run the scanner with its cwd pointed there.
 *
 * SECURITY: every subprocess call here uses spawnSync with array args. No exec,
 * no shell-form.
 */

import { describe as suite, it, expect, beforeAll, afterAll } from "vitest";

import { ON_DENO, ON_WINDOWS } from "../_helpers/runtime.js";
import { spawnSync } from "node:child_process";
import {
  writeFileSync,
  mkdtempSync,
  mkdirSync,
  existsSync,
  rmSync,
  symlinkSync,
  readFileSync,
  appendFileSync,
  copyFileSync,
  chmodSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const REPO_ROOT = process.cwd();
const SCANNER_PATH = join(REPO_ROOT, "scripts", "phi-scan.ts");
const OVERRIDES_PATH = join(REPO_ROOT, "phi-scan-overrides.md");
const TSX_BIN = join(REPO_ROOT, "node_modules", ".bin", "tsx");

// NCPDP Telecom separators (control chars).
const FS = "\x1c";
const RS = "\x1e";

/** A bare-numeric sentinel built from parts so no literal PHI-shaped digit string
 * lives in this source file (keeps CodeQL from flagging a hardcoded secret). The
 * scanner never prints it back, so a case anchors on the hit line: see `hitLine`. */
const digits = (...parts: string[]): string => parts.join("");

/** A non-test email built from parts, for the same reason `digits` exists: the
 * scanner now walks all of `test/`, so its own suite is inside the corpus it
 * guards and must not carry a literal address the gate would (correctly) flag. */
const email = (user: string, ...domain: string[]): string => `${user}@${domain.join(".")}`;

let dir: string;

// ---------------------------------------------------------------------------
// In-repo seeding: the only way to test the override gate honestly.
//
// A violator written to an OS temp dir is never enumerated by an all-mode scan,
// so overriding it proves nothing: the run comes back clean because the file was
// never in the target set, not because the override subtracted it. Seeded files
// therefore live under a real scan root and are removed in a `finally`.
// ---------------------------------------------------------------------------

/** A genuine violator: a real-looking patient name in a SCRIPT `<LastName>`. */
const VIOLATOR = `<?xml version="1.0" encoding="UTF-8"?>
<Message xmlns="http://www.ncpdp.org/schema/SCRIPT" version="2017071">
  <Body><NewRx><Patient><HumanPatient><Name><LastName>Anderson</LastName></Name></HumanPatient></Patient></NewRx></Body>
</Message>`;

// Seed locations are chosen so that NO other module enumerates the directory they
// land in. `test/script/serialize.test.ts` does a module-scope `readdirSync` of
// `test/fixtures/script/`, and Vitest runs test files in parallel, so a seed there
// would appear and vanish mid-collection and error that file outright. Seeding one
// directory up, and in `test/scripts/`, avoids every `readdirSync` in the suite.

/** Seeded under `test/fixtures/` (the historical root), but not in a read dir. */
const SEED_IN_FIXTURES = "test/fixtures/zz-phi-scan-seed-fixtures.xml";
/** Seeded under `test/` but OUTSIDE `fixtures/` (the root the scan used to miss). */
const SEED_OUTSIDE_FIXTURES = "test/scripts/zz-phi-scan-seed-outside.xml";

/** Write violators at repo-relative paths, run `fn`, then always remove them. */
function withSeeded<T>(relPaths: readonly string[], fn: () => T): T {
  try {
    for (const rel of relPaths) writeFileSync(join(REPO_ROOT, rel), VIOLATOR);
    return fn();
  } finally {
    for (const rel of relPaths) rmSync(join(REPO_ROOT, rel), { force: true });
  }
}

/** Append override-log entries for `rels`, run `fn`, then always restore the log. */
function withOverrides<T>(rels: readonly string[], fn: () => T): T {
  const original = readFileSync(OVERRIDES_PATH, "utf8");
  try {
    for (const rel of rels) {
      appendFileSync(
        OVERRIDES_PATH,
        `\n### ${rel}\n\n- **Date:** 2026-07-29\n- **Reason:** unit test\n` +
          `- **Approved by:** vitest\n- **Expires:** end of test run\n`,
      );
    }
    return fn();
  } finally {
    writeFileSync(OVERRIDES_PATH, original);
  }
}

/**
 * Whether this process can still read `path` after its mode bits were cleared.
 * Mode bits do not constrain a privileged user, and CI containers are not
 * guaranteed to run unprivileged, so the two `EACCES` cases below ask rather than
 * assume. Asking and returning early is honest; asserting `EACCES` under a uid that
 * cannot produce one would be a test that fails for a reason unrelated to the gate.
 */
function canStillRead(path: string): boolean {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}

/** The directory twin of `canStillRead`. */
function canStillList(path: string): boolean {
  try {
    readdirSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The denominator the scanner prints on every report line, or -1 if absent.
 *
 * NOT anchored on the closing paren: all mode now prints a SECOND number after it
 * (the blobs read from the git index), and pinning the paren here would have made
 * every case in this file assert the absence of that number without ever saying so.
 */
function scannedCount(r: RunResult): number {
  const m = /\((\d+) file\(s\) scanned/.exec(`${r.stdout}${r.stderr}`);
  const raw = m?.[1];
  return raw === undefined ? -1 : Number(raw);
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run the scanner with its cwd set to `cwd` (the scanner treats cwd as the repo root). */
function runScannerIn(cwd: string, args: string[]): RunResult {
  const r = spawnSync(TSX_BIN, [SCANNER_PATH, ...args], { cwd, encoding: "utf8", shell: false });
  return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function runScanner(args: string[]): RunResult {
  return runScannerIn(REPO_ROOT, args);
}

/** Write a fixture to the temp dir under a given name and scan it by path. */
function scan(name: string, content: string): RunResult {
  const path = join(dir, name);
  writeFileSync(path, content);
  return runScanner([path]);
}

/** A minimal well-formed SCRIPT NewRx wrapping an inner Patient/body fragment. */
function scriptMsg(inner: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Message xmlns="http://www.ncpdp.org/schema/SCRIPT" version="2017071">
  <Header><MessageID>SYNTH-MSG-0001</MessageID></Header>
  <Body><NewRx>${inner}</NewRx></Body>
</Message>`;
}

/**
 * One line of a hit report, exactly as the scanner prints it: the place and the rule,
 * and nothing else. A finding never carries the text it matched, so a case that proves
 * a detector fired anchors on this line and never on the token it planted.
 */
function hitLine(location: string, rule: string): string {
  return `  location=${location} (${rule})\n`;
}

/** The rule a name token outside the allow-list is reported under. */
const NAME_RULE = "person-name token not in synthetic allow-list";
/** The rule a date of birth outside the allow-list is reported under. */
const DOB_RULE = "date of birth not in synthetic allow-list";
/** The rule a street line outside the allow-list is reported under. */
const ADDRESS_RULE = "street address not in synthetic allow-list";

/**
 * Skipped on Windows, every test in this file: each one starts the scanner through
 * `node_modules/.bin/tsx`, a `.cmd` shim there that a subprocess call without a shell cannot start,
 * and many build POSIX fixtures (symbolic links, a FIFO). The scanner is this repository's own
 * tooling, not the library, and it runs on Linux in CI and in the pre-commit hook.
 */
const describe = suite.skipIf(ON_WINDOWS);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ncpdp-phi-scan-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Negative tests: genuinely synthetic, allow-listed content PASSES
// ---------------------------------------------------------------------------

describe("phi-scan: synthetic / allow-listed content passes (exit 0)", () => {
  it("a clean synthetic SCRIPT message exits 0", () => {
    const r = scan(
      "clean.xml",
      scriptMsg(
        `<Patient><HumanPatient><Name><LastName>Testpatient</LastName><FirstName>Avery</FirstName></Name>` +
          `<DateOfBirth><Date>1990-04-12</Date></DateOfBirth></HumanPatient></Patient>`,
      ),
    );
    expect(r.code, `stderr: ${r.stderr}`).toBe(0);
  });

  it("a clean synthetic Telecom message exits 0", () => {
    // Patient DOB C4 (allow-listed) + cardholder C2 (prefixed synthetic).
    const r = scan(
      "clean.ncpdp",
      `999999D0B1PCN0000000101PHARM12345  20260629SW00000000` +
        `${RS}AM01${FS}C419850722${FS}C51${RS}AM04${FS}C2SYNTHCARD09`,
    );
    expect(r.code, `stderr: ${r.stderr}`).toBe(0);
  });

  it("a written date under a non-DOB parent is NOT flagged as a DOB", () => {
    const r = scan(
      "written.xml",
      scriptMsg(
        `<Patient><HumanPatient><Name><LastName>Doe</LastName></Name></HumanPatient></Patient>` +
          `<MedicationPrescribed><WrittenDate><Date>2004-07-19</Date></WrittenDate></MedicationPrescribed>`,
      ),
    );
    expect(r.code, `stderr: ${r.stderr}`).toBe(0);
  });

  it("a business/org name is NOT flagged as a person name", () => {
    const r = scan(
      "org.xml",
      scriptMsg(`<Pharmacy><BusinessName>Riverside Community Pharmacy</BusinessName></Pharmacy>`),
    );
    expect(r.code, `stderr: ${r.stderr}`).toBe(0);
  });

  it("the committed corpus (all-mode) is clean, over a non-trivial number of files", () => {
    const r = runScanner([]);
    expect(r.code, `stderr: ${r.stderr}`).toBe(0);
    expect(r.stdout).toMatch(/OK: no hits/);
    // A clean run and a run that scanned nothing print the same words without the
    // denominator. Assert it, so "OK" can never be satisfied by an empty scan.
    expect(scannedCount(r)).toBeGreaterThanOrEqual(100);
  });
});

// ---------------------------------------------------------------------------
// Positive tests: SCRIPT (XML) real-looking PHI is CAUGHT
// ---------------------------------------------------------------------------

describe("phi-scan SCRIPT: names", () => {
  it("catches a real patient name in <LastName>/<FirstName>", () => {
    const r = scan(
      "name.xml",
      scriptMsg(
        `<Patient><HumanPatient><Name><LastName>Anderson</LastName><FirstName>Michael</FirstName></Name></HumanPatient></Patient>`,
      ),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(hitLine("<LastName>", NAME_RULE));
    expect(r.stderr).toContain(hitLine("<FirstName>", NAME_RULE));
  });

  it("catches a real prescriber name (provider names are PHI too)", () => {
    const r = scan(
      "prescriber.xml",
      scriptMsg(
        `<Prescriber><NonVeterinarian><Name><LastName>Kowalski</LastName><FirstName>Ewa</FirstName></Name></NonVeterinarian></Prescriber>`,
      ),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(hitLine("<LastName>", NAME_RULE));
  });

  it("catches a name in a namespace-prefixed, mixed-case tag", () => {
    const r = scan(
      "ns.xml",
      scriptMsg(`<Patient><Name><ns:LASTNAME>Okafor</ns:LASTNAME></Name></Patient>`),
    );
    expect(r.code).toBe(1);
    // The location is the tag as the file spells it, with the prefix stripped.
    expect(r.stderr).toContain(hitLine("<LASTNAME>", NAME_RULE));
  });
});

describe("phi-scan SCRIPT: date of birth", () => {
  it("catches a DOB not in the allow-list", () => {
    const r = scan(
      "dob.xml",
      scriptMsg(
        `<Patient><HumanPatient><Name><LastName>Doe</LastName></Name>` +
          `<DateOfBirth><Date>1977-07-07</Date></DateOfBirth></HumanPatient></Patient>`,
      ),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(hitLine("<DateOfBirth>", DOB_RULE));
  });

  // A DOB-scoped field must fail CLOSED: a real DOB in a non-year-first rendering
  // must NOT slip through just because the normalizer expects CCYYMMDD (refuter
  // regression: the detector previously silently accepted these).
  it.each([
    ["us-slash.xml", "07/07/1977"],
    ["eu-dot.xml", "13.11.1975"],
    ["spelled.xml", "November 30, 1975"],
    ["dd-mon.xml", "30-NOV-1975"],
  ])("catches a non-year-first DOB rendering (%s)", (file, date) => {
    const r = scan(
      file,
      scriptMsg(
        `<Patient><HumanPatient><DateOfBirth><Date>${date}</Date></DateOfBirth></HumanPatient></Patient>`,
      ),
    );
    expect(r.code, `stderr: ${r.stderr}`).toBe(1);
    expect(r.stderr).toMatch(/DateOfBirth/);
  });

  it("does NOT flag an empty DOB field (no date signal)", () => {
    const r = scan(
      "empty-dob.xml",
      scriptMsg(
        `<Patient><HumanPatient><DateOfBirth><Date></Date></DateOfBirth></HumanPatient></Patient>`,
      ),
    );
    expect(r.code, `stderr: ${r.stderr}`).toBe(0);
  });
});

describe("phi-scan SCRIPT: identifiers", () => {
  it("catches an SSN in <SocialSecurity>", () => {
    const ssn = digits("900", "55", "0001"); // 9xx area = never a real SSN
    const r = scan(
      "ssn.xml",
      scriptMsg(
        `<Patient><HumanPatient><Identification><SocialSecurity>${ssn}</SocialSecurity></Identification></HumanPatient></Patient>`,
      ),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      hitLine("<SocialSecurity>", "identifier (<SocialSecurity>) not in synthetic allow-list"),
    );
  });

  it("catches a bare-numeric member id in <CardholderID>", () => {
    const id = digits("48291", "043");
    const r = scan(
      "member.xml",
      scriptMsg(
        `<Benefit><PayerIdentification><CardholderID>${id}</CardholderID></PayerIdentification></Benefit>`,
      ),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      hitLine("<CardholderID>", "identifier (<CardholderID>) not in synthetic allow-list"),
    );
  });
});

describe("phi-scan SCRIPT: address + phone", () => {
  it("catches a real street address", () => {
    const r = scan(
      "addr.xml",
      scriptMsg(
        `<Patient><Address><AddressLine1>742 Evergreen Terrace</AddressLine1></Address></Patient>`,
      ),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(hitLine("<AddressLine1>", ADDRESS_RULE));
  });

  it("catches a phone without the 555 fake-exchange convention", () => {
    const phone = digits("312", "867", "5309");
    const r = scan(
      "phone.xml",
      scriptMsg(
        `<Patient><CommunicationNumber><Number>${phone}</Number><Qualifier>TE</Qualifier></CommunicationNumber></Patient>`,
      ),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/Number/);
  });
});

// ---------------------------------------------------------------------------
// Positive tests: Telecom (delimited) real-looking PHI is CAUGHT
// ---------------------------------------------------------------------------

const TELECOM_HEADER = "999999D0B1PCN0000000101PHARM12345  20260629SW00000000";

describe("phi-scan Telecom: patient segment", () => {
  it("catches a patient name in CB/CA", () => {
    const r = scan(
      "name.ncpdp",
      `${TELECOM_HEADER}${RS}AM01${FS}CBAnderson${FS}CAMichael${FS}C419850722`,
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(hitLine("CB", NAME_RULE));
    expect(r.stderr).toContain(hitLine("CA", NAME_RULE));
  });

  it("catches a DOB in C4", () => {
    const r = scan("dob.ncpdp", `${TELECOM_HEADER}${RS}AM01${FS}C419770707`);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(hitLine("C4", DOB_RULE));
  });

  it("catches a non-year-first DOB in C4 (fails closed)", () => {
    const r = scan("dob-slash.ncpdp", `${TELECOM_HEADER}${RS}AM01${FS}C407/07/1977`);
    expect(r.code, `stderr: ${r.stderr}`).toBe(1);
    expect(r.stderr).toMatch(/location=C4/);
  });

  it("catches a bare-numeric cardholder id in C2", () => {
    const id = digits("30000", "1234");
    const r = scan("member.ncpdp", `${TELECOM_HEADER}${RS}AM04${FS}C2${id}`);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      hitLine("C2", "cardholder / member id (C2) not in synthetic allow-list"),
    );
  });

  it("catches an SSN-shaped patient id in CY", () => {
    const ssn = digits("900", "55", "0002");
    const r = scan("patid.ncpdp", `${TELECOM_HEADER}${RS}AM01${FS}CY${ssn}`);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      hitLine("CY", "patient identifier (CY) not in synthetic allow-list"),
    );
  });

  it("catches a street address in CM and a non-555 phone in CQ", () => {
    const phone = digits("312", "867", "5309");
    const r = scan(
      "addr.ncpdp",
      `${TELECOM_HEADER}${RS}AM01${FS}CM742 Evergreen Terrace${FS}CQ${phone}`,
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(hitLine("CM", ADDRESS_RULE));
    expect(r.stderr).toMatch(/location=CQ/);
  });

  it("field-id detection is NOT bypassed by a corrupt Segment Identification", () => {
    // The AM value is garbage (segment mislabeled), but the C4 field id is still
    // self-identifying: the DOB must still be caught.
    const r = scan("corrupt-seg.ncpdp", `${TELECOM_HEADER}${RS}AMZZ${FS}C419770707`);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(hitLine("C4", DOB_RULE));
  });

  it("the routing header alone (no patient fields) is clean", () => {
    const r = scan("header-only.ncpdp", `${TELECOM_HEADER}${RS}AM21${FS}ANP`);
    expect(r.code, `stderr: ${r.stderr}`).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Cross-cutting shape checks + format detection
// ---------------------------------------------------------------------------

describe("phi-scan: cross-cutting shape checks", () => {
  it("catches a dashed SSN in a SCRIPT free-text note", () => {
    const ssn = [digits("900"), digits("55"), digits("0003")].join("-");
    const r = scan(
      "note.xml",
      scriptMsg(`<MedicationPrescribed><Note>SSN on file ${ssn}</Note></MedicationPrescribed>`),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/dashed SSN pattern/);
  });

  it("catches a non-test email anywhere", () => {
    const addr = email("avery", "realpharmacy", "org");
    const r = scan(
      "email.xml",
      scriptMsg(`<MedicationPrescribed><Note>reach ${addr}</Note></MedicationPrescribed>`),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/email with non-test domain/);
  });

  it("scans a mis-extensioned XML fixture by content (still catches PHI)", () => {
    // THIS TEST USED TO ASSERT THE OPPOSITE OF ITS OWN TITLE. It was named for the
    // content-first claim and pinned exit 0 (no hits), with a comment explaining
    // that a non-fixture-like path fell to the conservative shape pass. That was a
    // faithful description of the code and a false description of the gate, and it
    // is why the gap read as covered. The assertion is what changed: detection is
    // now genuinely content-first, so the title is the contract.
    const r = scan(
      "mislabeled.txt",
      scriptMsg(`<Patient><Name><LastName>Anderson</LastName></Name></Patient>`),
    );
    expect(r.code, `stderr: ${r.stderr}`).toBe(1);
    expect(r.stderr).toContain(hitLine("<LastName>", NAME_RULE));
  });

  it("gives byte-identical SCRIPT content the same verdict at EVERY extension", () => {
    // The defect this suite exists to keep closed: the file NAME decided whether a
    // SCRIPT message was structurally read. Measured on the base commit, one
    // byte-identical document scored 2 hits as `.xml`, exit 0 as `.ts` / `.txt` /
    // `.dat` / `.json`, and exit 0 as `.ncpdp` (where the extension routed XML into
    // the Telecom tokenizer, which finds no field ids in it). Asserting SAMENESS
    // rather than a per-extension expectation is deliberate: within the list below it
    // reds on a name-keyed gate whatever shape that gate takes.
    //
    // BOUND ON ITS REACH TWICE, because a test that overstates what it covers is how
    // the gap it replaces stayed hidden. It holds for SELF-IDENTIFYING payloads only:
    // a payload the content test declines (a fragment, an empty file) still routes on
    // its extension by design, and this body cannot observe that arm. The
    // `.xml`-fragment test below is the one that pins it, and residual (c) in
    // `detectFormat` records that the arm is case-sensitive. And the extension LIST is
    // finite, so a gate keyed on something outside it is invisible here: a seeded
    // `path.endsWith(".md") || <no dot in the basename> -> "none"` leaves every test in
    // this file green. Widen the list when you learn of a shape; do not read this as
    // covering all names.
    const body = scriptMsg(
      `<Patient><HumanPatient><Name><LastName>Anderson</LastName>` +
        `<FirstName>Marguerite</FirstName></Name></HumanPatient></Patient>`,
    );
    const results = ["xml", "ncpdp", "ts", "txt", "dat", "json", "XML", "edi"].map((ext) => ({
      ext,
      r: scan(`differential.${ext}`, body),
    }));
    const first = results[0];
    expect(first).toBeDefined();
    if (first === undefined) return;
    // Pinned, so "all identical" can never be satisfied by all-clean.
    expect(first.r.code, `stderr: ${first.r.stderr}`).toBe(1);
    expect(first.r.stderr).toMatch(/location=<LastName>/);
    expect(first.r.stderr).toMatch(/location=<FirstName>/);
    for (const { ext, r } of results) {
      expect(r.code, `.${ext} diverged; stderr: ${r.stderr}`).toBe(first.r.code);
      // Compare the hit lines themselves, not just the exit code: a scan routed to
      // the WRONG NCPDP format also exits 1 whenever the shape pass finds anything.
      const locations = (s: string): string[] =>
        [...s.matchAll(/^ {2}location=(\S+)/gm)].map((m) => m[1] ?? "").sort();
      expect(locations(r.stderr), `.${ext} hit locations diverged`).toEqual(
        locations(first.r.stderr),
      );
    }
  });

  it("gives byte-identical Telecom content the same verdict at EVERY extension", () => {
    const body = `${TELECOM_HEADER}${RS}AM01${FS}CBAnderson${FS}C4${digits("1977", "07", "07")}`;
    const results = ["ncpdp", "xml", "ts", "txt", "dat"].map((ext) => ({
      ext,
      r: scan(`differential-telecom.${ext}`, body),
    }));
    const first = results[0];
    expect(first).toBeDefined();
    if (first === undefined) return;
    expect(first.r.code, `stderr: ${first.r.stderr}`).toBe(1);
    expect(first.r.stderr).toMatch(/location=CB/);
    expect(first.r.stderr).toMatch(/location=C4/);
    for (const { ext, r } of results) {
      expect(r.code, `.${ext} diverged; stderr: ${r.stderr}`).toBe(first.r.code);
      expect(r.stderr.replace(/differential-telecom\.\w+/g, "<path>")).toBe(
        first.r.stderr.replace(/differential-telecom\.\w+/g, "<path>"),
      );
    }
  });

  it("keeps the extension as a FALLBACK, so no .xml coverage was traded away", () => {
    // Content-first must not become content-ONLY, or the widening would be a trade
    // rather than a superset. A `.xml` fixture whose payload is a FRAGMENT (leading
    // prose, so it does not start with `<`) fails the document test; the base commit
    // scanned it structurally on the extension alone, and it still must. This is the
    // assertion that would red if someone "simplified" `detectFormat` by deleting
    // the two extension arms.
    const r = scan(
      "fragment.xml",
      `preamble text, then a fragment\n<LastName>Anderson</LastName>\n`,
    );
    expect(r.code, `stderr: ${r.stderr}`).toBe(1);
    expect(r.stderr).toMatch(/location=<LastName>/);
  });

  it("KNOWN RESIDUAL: a message EMBEDDED in a string literal is not structurally scanned", () => {
    // This is the gap the widening deliberately did NOT close, made executable so it
    // is a decision rather than an accident. The payload as a whole is not a document
    // (it does not start with `<`), so it gets the conservative shape pass: a dashed
    // SSN or a non-test email in it IS caught, a name or a DOB is NOT. Sniffing XML
    // out of arbitrary TypeScript has its own false-positive surface, and a PHI gate
    // that cries wolf gets bypassed. If this test ever reds, the gate got WIDER, not
    // narrower: re-read the false-positive argument before deleting it.
    const path = join(dir, "example.ts");
    writeFileSync(path, 'const example = "<LastName>Anderson</LastName>";\n');
    const r = runScanner([path]);
    expect(r.code, `stderr: ${r.stderr}`).toBe(0);

    // ...and the shape pass over that same embedded literal is NOT vacuous.
    const withSsn = join(dir, "example-ssn.ts");
    const ssn = [digits("900"), digits("55"), digits("0009")].join("-");
    writeFileSync(withSsn, `const example = "<Note>SSN ${ssn}</Note>";\n`);
    const r2 = runScanner([withSsn]);
    expect(r2.code, `stderr: ${r2.stderr}`).toBe(1);
    expect(r2.stderr).toMatch(/dashed SSN pattern/);
  });
});

// ---------------------------------------------------------------------------
// Dispatch: the two content signals are not exclusive, and the fallback arm is
// case-insensitive.
//
// These pin the two residuals the content-first dispatch measured and left open.
// Both were verified RED on `e1d9a34` (the commit that shipped content-first
// dispatch) before this block existed, with the differentials named per test. They
// are pins first: the point is that the next `detectFormats` change cannot reopen
// either one silently.
// ---------------------------------------------------------------------------

/** Sorted `location=` values from a run, the same comparison the extension
 * differential above uses: an exit code alone cannot tell a structural hit from a
 * shape hit, and a wrongly-routed scan still exits 1 whenever the shape pass fires. */
function hitLocations(stderr: string): string[] {
  return [...stderr.matchAll(/^ {2}location=(\S+)/gm)].map((m) => m[1] ?? "").sort();
}

describe("phi-scan dispatch: content signals are not exclusive", () => {
  it("one stray separator byte does NOT downgrade a whole SCRIPT document", () => {
    // MEASURED ON `e1d9a34`: this document scored 0 hits at EVERY extension, `.xml`
    // included, because a single `0x1C` anywhere satisfied the Telecom test and the
    // Telecom tokenizer finds no field ids in XML. The identical document without
    // that byte scored 2 at every extension, which is the differential: one byte of
    // corruption, in a `<Note>` the patient block does not even touch, silenced the
    // whole gate. Real-world bytes are exactly where a stray control character comes
    // from, so this is the direction that matters.
    const inner =
      `<Patient><HumanPatient><Name><LastName>Anderson</LastName>` +
      `<FirstName>Marguerite</FirstName></Name></HumanPatient></Patient>`;
    const clean = scriptMsg(inner);
    const strayed = scriptMsg(
      `${inner}<MedicationPrescribed><Note>dispensed${FS}as written</Note></MedicationPrescribed>`,
    );

    const baseline = scan("stray-baseline.xml", clean);
    expect(baseline.code, `stderr: ${baseline.stderr}`).toBe(1);
    expect(hitLocations(baseline.stderr)).toEqual(["<FirstName>", "<LastName>"]);

    for (const ext of ["xml", "XML", "ncpdp", "ts", "txt", "dat", "json"]) {
      const r = scan(`stray.${ext}`, strayed);
      expect(r.code, `.${ext} did not red; stderr: ${r.stderr}`).toBe(1);
      expect(hitLocations(r.stderr), `.${ext} hit locations diverged`).toEqual(
        hitLocations(baseline.stderr),
      );
    }
  });

  it("keeps the field-id scan on a Telecom transmission inside an XML envelope", () => {
    // The other direction, and the reason the fix is a UNION rather than a flipped
    // precedence. Ranking the XML signal over the separator signal would have closed
    // the test above by opening this one: a Telecom message carried inside an XML
    // document is a document AND has separators, and it must still be tokenized on
    // its field ids. Neither content signal outranks the other.
    const r = scan(
      "enveloped.xml",
      scriptMsg(
        `<Attachment>${TELECOM_HEADER}${RS}AM01${FS}CBAnderson${FS}C4${digits("1977", "07", "07")}</Attachment>`,
      ),
    );
    expect(r.code, `stderr: ${r.stderr}`).toBe(1);
    expect(hitLocations(r.stderr)).toEqual(["C4", "CB"]);
  });

  it("reports a cross-cutting shape hit ONCE when both scanners run", () => {
    // The bookkeeping half of the union. Each structural scanner used to call the
    // shape pass itself, so a payload earning both would have reported every dashed
    // SSN twice: a gate that double-counts is a gate whose numbers stop being read.
    const ssn = [digits("900"), digits("55"), digits("0007")].join("-");
    const r = scan(
      "both-shapes.xml",
      scriptMsg(`<MedicationPrescribed><Note>SSN ${ssn}${FS}on file</Note></MedicationPrescribed>`),
    );
    expect(r.code, `stderr: ${r.stderr}`).toBe(1);
    expect(r.stderr.match(/dashed SSN pattern/g) ?? []).toHaveLength(1);
  });
});

describe("phi-scan dispatch: the extension fallback is case-insensitive", () => {
  it("routes a `.XML` FRAGMENT exactly as it routes `.xml`", () => {
    // MEASURED ON `e1d9a34`: `.xml` -> 1 hit `<LastName>`, `.XML` and `.Xml` -> 0.
    // A fragment is the only payload this arm decides, since a document routes on
    // its own bytes; that is why the differential has to be built from one.
    const fragment = `preamble text, then a fragment\n<LastName>Anderson</LastName>\n`;
    const lower = scan("case-fragment.xml", fragment);
    expect(lower.code, `stderr: ${lower.stderr}`).toBe(1);
    expect(hitLocations(lower.stderr)).toEqual(["<LastName>"]);
    for (const ext of ["XML", "Xml", "xML"]) {
      const r = scan(`case-fragment.${ext}`, fragment);
      expect(r.code, `.${ext} did not red; stderr: ${r.stderr}`).toBe(1);
      expect(hitLocations(r.stderr), `.${ext} diverged from .xml`).toEqual(
        hitLocations(lower.stderr),
      );
    }
  });

  it("routes a `.NCPDP` separator-less field token exactly as it routes `.ncpdp`", () => {
    // The Telecom half of the same arm, and it needs a payload with NO separator:
    // one WITH a separator routes on its bytes, so it could never observe the
    // extension. MEASURED ON `e1d9a34`: `.ncpdp` -> 1 hit `CB`, `.NCPDP` -> 0.
    const token = `CBAnderson`;
    const lower = scan("case-token.ncpdp", token);
    expect(lower.code, `stderr: ${lower.stderr}`).toBe(1);
    expect(hitLocations(lower.stderr)).toEqual(["CB"]);
    for (const ext of ["NCPDP", "Ncpdp", "nCpDp"]) {
      const r = scan(`case-token.${ext}`, token);
      expect(r.code, `.${ext} did not red; stderr: ${r.stderr}`).toBe(1);
      expect(hitLocations(r.stderr), `.${ext} diverged from .ncpdp`).toEqual(
        hitLocations(lower.stderr),
      );
    }
  });

  it("KNOWN RESIDUAL: the fallback still matches the WHOLE suffix only", () => {
    // The case fold widens which NAMES match; it does not widen the SHAPE that
    // matches. A fragment named `.xml.bak` or `.ncpdp.orig` still gets the shape
    // pass only. Written down and pinned rather than closed: a suffix-anywhere match
    // would route on any name containing `.xml`, and the false-positive argument
    // that deleted the path predicate applies here too. If this test ever reds, the
    // fallback got wider: re-read that argument before deleting it.
    const fragment = scan("residual-fragment.xml.bak", `prose\n<LastName>Anderson</LastName>\n`);
    expect(fragment.code, `stderr: ${fragment.stderr}`).toBe(0);
    const token = scan("residual-token.ncpdp.orig", `CBAnderson`);
    expect(token.code, `stderr: ${token.stderr}`).toBe(0);
  });

  it("KNOWN RESIDUAL: ONE content signal still suppresses the fallback entirely", () => {
    // The stray-separator downgrade survives one level down, on a payload that is NOT
    // a document. The separator test claims this fragment, the document test cannot
    // (leading prose), and a claimed payload never reaches the extension arm: so the
    // `.xml` that would have routed it to the SCRIPT scanner is never consulted.
    // MEASURED IDENTICAL ON `e1d9a34` AND HERE: 0 hits with the byte, 1 hit
    // (`<LastName>`) without it. Unchanged by the union rather than closed by it, and
    // pinned so the next reader finds the bound instead of the closure claim: the
    // union closes this for a well-formed DOCUMENT, which is the case the item named.
    // If this test ever reds, the gate got WIDER, not narrower: someone unioned the
    // extension fallback in as well. That is a real closure. RECORD it (here, in
    // `detectFormats`' residual (d), and in `phi-scan-overrides.md`) rather than
    // deleting the test to get green.
    const fragment = `preamble text, then a fragment\n<LastName>Anderson</LastName>\n`;
    const clean = scan("suppressed-clean.xml", fragment);
    expect(clean.code, `stderr: ${clean.stderr}`).toBe(1);
    expect(hitLocations(clean.stderr)).toEqual(["<LastName>"]);

    const strayed = scan("suppressed-stray.xml", `${fragment}note: a${FS}b\n`);
    expect(strayed.code, `stderr: ${strayed.stderr}`).toBe(0);
  });

  it("KNOWN RESIDUAL: a separator-less Telecom token is reached ONLY by the fallback", () => {
    // This is the arm's whole reason for existing, stated as a limit rather than a
    // claim: a single field token has no separator, so no content signal fires and a
    // file named neither `.ncpdp` nor `.xml` is invisible to the field-id scan. That
    // is also why deleting the fallback to "simplify" the case fold would be a
    // trade, not a simplification: it would take the `.ncpdp` case above with it.
    const r = scan("residual-token.dat", `CBAnderson`);
    expect(r.code, `stderr: ${r.stderr}`).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// --allow-fixture override gate
// ---------------------------------------------------------------------------

describe("phi-scan: --allow-fixture override gate", () => {
  it("rejects --allow-fixture without an override-log entry (exit 2)", () => {
    withSeeded([SEED_IN_FIXTURES], () => {
      // Sanity: the seeded file is a genuine violator of an all-mode scan.
      const sanity = runScanner([]);
      expect(sanity.code).toBe(1);
      expect(sanity.stderr).toMatch(/zz-phi-scan-seed-fixtures/);

      const r = runScanner(["--allow-fixture", SEED_IN_FIXTURES]);
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(/phi-scan-overrides\.md/);
    });
  });

  it("RECORDS then REFUSES a logged --allow-fixture, and still reports the other violator", () => {
    // THIS CASE USED TO ASSERT EXIT 1 AND A CLEAN SUBTRACTION, and that expectation
    // is what the completeness rule retired: the overridden file was withdrawn after
    // being enumerated, so the run had no verdict to give about it and said nothing
    // at all. It now refuses (exit 2) and NAMES it. The other violator is still
    // reported, which is the assertion that distinguishes a refusal from a collapse:
    // a collapsed scan would report neither.
    withSeeded([SEED_IN_FIXTURES, SEED_OUTSIDE_FIXTURES], () => {
      withOverrides([SEED_IN_FIXTURES], () => {
        const r = runScanner(["--allow-fixture", SEED_IN_FIXTURES]);
        expect(r.code, `stderr: ${r.stderr}`).toBe(2);
        expect(r.stderr).toMatch(/enumerated and never read/);
        expect(r.stderr).toMatch(/- test\/fixtures\/zz-phi-scan-seed-fixtures\.xml/);
        expect(r.stderr).toMatch(/zz-phi-scan-seed-outside/);
      });
    });
  });

  it("cannot reach exit 0 by overriding every violator", () => {
    // The shape this whole rule exists for, and the one the old suite asserted the
    // opposite of: with every violator withdrawn the run used to print `OK: no hits`
    // over a corpus carrying two live ones.
    withSeeded([SEED_IN_FIXTURES, SEED_OUTSIDE_FIXTURES], () => {
      withOverrides([SEED_IN_FIXTURES, SEED_OUTSIDE_FIXTURES], () => {
        const r = runScanner([
          "--allow-fixture",
          SEED_IN_FIXTURES,
          "--allow-fixture",
          SEED_OUTSIDE_FIXTURES,
        ]);
        expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
        expect(r.stdout).not.toMatch(/OK: no hits/);
        expect(r.stderr).toMatch(/2 targets were enumerated and never read/);
      });
    });
  });
});

// ---------------------------------------------------------------------------
// The observation invariant: the scan must never report OK over nothing.
//
// This block exists because the previous suite asserted the opposite and was
// wrong: `--allow-fixture X` with no positional path used to seed the target set
// with `[X]`, subtract `X`, scan zero files, print "OK: no hits" and exit 0. The
// old test read that exit 0 as proof the override worked.
// ---------------------------------------------------------------------------

describe("phi-scan: the scan can never observe nothing", () => {
  it("a bare --allow-fixture still ENUMERATES the whole corpus, not just that file", () => {
    withSeeded([SEED_IN_FIXTURES, SEED_OUTSIDE_FIXTURES], () => {
      withOverrides([SEED_IN_FIXTURES], () => {
        const r = runScanner(["--allow-fixture", SEED_IN_FIXTURES]);
        // The denominator is the direct observation: a collapsed run scanned 0. It
        // rides on the hit footer, which is printed before the refusal, so the
        // number is still available to a reader of a refused run.
        expect(scannedCount(r)).toBeGreaterThanOrEqual(100);
      });
    });
  });

  it("refuses (exit 2) when overrides would empty the target set", () => {
    withSeeded([SEED_IN_FIXTURES], () => {
      withOverrides([SEED_IN_FIXTURES], () => {
        // paths-mode with exactly one named target, and that target overridden. The
        // dedicated `every file was excluded` invariant that used to answer this was
        // deleted with the subtraction it described (its remedy line told the reader
        // to narrow the overrides, which under the completeness rule still refuses).
        // The completeness rule answers it now, and names the path rather than
        // quoting a count.
        const r = runScanner([SEED_IN_FIXTURES, "--allow-fixture", SEED_IN_FIXTURES]);
        expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
        expect(r.stderr).toMatch(/enumerated and never read/);
        expect(r.stderr).toMatch(/- test\/fixtures\/zz-phi-scan-seed-fixtures\.xml/);
      });
    });
  });

  it("refuses (exit 2) an override that subtracts nothing", () => {
    // Logged, so the override-log gate passes, but it matches no scanned file:
    // a stale entry that reads as a live bypass while doing nothing.
    const stale = "test/fixtures/script/zz-phi-scan-never-existed.xml";
    withOverrides([stale], () => {
      const r = runScanner(["--allow-fixture", stale]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toMatch(/matched no scanned file/);
    });
  });

  it("reports the denominator alongside every OK", () => {
    const r = runScanner([]);
    expect(r.stdout).toMatch(
      /OK: no hits \(\d+ file\(s\) scanned, \d+ additional blob\(s\) read from the git index\)/,
    );
  });
});

// ---------------------------------------------------------------------------
// --staged: the pre-commit path
// ---------------------------------------------------------------------------

/** Padding that makes git score a modified copy as a RENAME rather than add+delete. */
const PADDING = Array.from({ length: 60 }, (_, i) => `  <Filler>padding line ${i}</Filler>`).join(
  "\n",
);

/**
 * Build a throwaway git repo the scanner can run inside: its own allow-list, an
 * empty override log, and a git identity. Staged-mode needs a real git index, and
 * mutating THIS repo's index from a test is not an acceptable way to get one.
 */
function makeScratchRepo(): { root: string; git: (...a: string[]) => string } {
  const root = mkdtempSync(join(tmpdir(), "ncpdp-phi-scan-repo-"));
  // EVERY declared scan root, not just the two the staged-mode cases needed. This
  // harness used to create `scripts/` and `test/` only, so every all-mode sweep run
  // against it was itself an instance of the defect the `scan roots: the declaration`
  // suite pins: `src/` was missing, `walk` returned silently, and the sweep reported
  // OK over a tree with a declared root it never opened. Keep this in step with
  // `SCAN_ROOTS`; a scratch repo that cannot pass the root check is not a repo this
  // scanner is meant to report on.
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "test", "fixtures", "script"), { recursive: true });
  copyFileSync(
    join(REPO_ROOT, "scripts", "phi-allow-list.txt"),
    join(root, "scripts", "phi-allow-list.txt"),
  );
  writeFileSync(join(root, "phi-scan-overrides.md"), "# phi-scan bypass log\n\n## Entries\n\n");
  const git = (...a: string[]): string =>
    spawnSync("git", a, { cwd: root, encoding: "utf8", shell: false }).stdout ?? "";
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  return { root, git };
}

describe("phi-scan --staged", () => {
  it("catches PHI added to a staged fixture", () => {
    const { root, git } = makeScratchRepo();
    try {
      const rel = "test/fixtures/script/newrx.xml";
      writeFileSync(join(root, rel), `<Message>\n${PADDING}\n</Message>`);
      git("add", "-A");
      git("commit", "-qm", "base");
      writeFileSync(
        join(root, rel),
        `<Message><Name><LastName>Kowalczyk</LastName></Name>\n${PADDING}\n</Message>`,
      );
      git("add", "-A");
      const r = runScannerIn(root, ["--staged"]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(1);
      expect(r.stderr).toContain(hitLine("<LastName>", NAME_RULE));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("catches PHI in a fixture that was RENAMED and edited in the same commit", () => {
    // `--diff-filter=AM` does not match an `R` entry, and git detects renames by
    // default, so a `git mv` plus a small edit used to stage real PHI that the
    // pre-commit gate never opened: it printed OK over a plausible denominator.
    const { root, git } = makeScratchRepo();
    try {
      writeFileSync(
        join(root, "test/fixtures/script/orig.xml"),
        `<Message>\n${PADDING}\n</Message>`,
      );
      git("add", "-A");
      git("commit", "-qm", "base");
      git("mv", "test/fixtures/script/orig.xml", "test/fixtures/script/moved.xml");
      writeFileSync(
        join(root, "test/fixtures/script/moved.xml"),
        `<Message><Name><LastName>Kowalczyk</LastName></Name>\n${PADDING}\n</Message>`,
      );
      git("add", "-A");
      // Precondition: git really did score this as a rename. Without this the test
      // could pass on an add+delete and prove nothing about the blind spot.
      expect(git("diff", "--cached", "--name-status")).toMatch(/^R\d+/m);

      const r = runScannerIn(root, ["--staged"]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(1);
      expect(r.stderr).toContain(hitLine("<LastName>", NAME_RULE));
      expect(r.stderr).toMatch(/moved\.xml/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("catches PHI in a staged TYPECHANGE (symlink replaced by a real file)", () => {
    // Staged as `T`, which an upper-case `--diff-filter` allow-list does not name.
    // This is the test for the POLARITY of that filter, not for one more letter:
    // `--diff-filter=d` enumerates every status except deletions, so a letter nobody
    // thought of costs a wasted scan rather than a missed one.
    const { root, git } = makeScratchRepo();
    try {
      writeFileSync(
        join(root, "test/fixtures/script/real.xml"),
        `<Message>\n${PADDING}\n</Message>`,
      );
      symlinkSync("real.xml", join(root, "test/fixtures/script/link.xml"));
      git("add", "-A");
      git("commit", "-qm", "base");
      rmSync(join(root, "test/fixtures/script/link.xml"), { force: true });
      writeFileSync(
        join(root, "test/fixtures/script/link.xml"),
        `<Message><Name><LastName>Kowalczyk</LastName></Name></Message>`,
      );
      git("add", "-A");
      expect(git("diff", "--cached", "--name-status")).toMatch(/^T/m);

      const r = runScannerIn(root, ["--staged"]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(1);
      expect(r.stderr).toContain(hitLine("<LastName>", NAME_RULE));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not enumerate a staged DELETION (no blob to read)", () => {
    const { root, git } = makeScratchRepo();
    try {
      writeFileSync(
        join(root, "test/fixtures/script/gone.xml"),
        `<Message>\n${PADDING}\n</Message>`,
      );
      git("add", "-A");
      git("commit", "-qm", "base");
      git("rm", "-q", "test/fixtures/script/gone.xml");
      const r = runScannerIn(root, ["--staged"]);
      expect(r.code, `stderr: ${r.stderr}`).toBe(0);
      expect(scannedCount(r)).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("nothing staged is the one legitimate empty scan (exit 0, denominator 0)", () => {
    const { root, git } = makeScratchRepo();
    try {
      writeFileSync(
        join(root, "test/fixtures/script/newrx.xml"),
        `<Message>\n${PADDING}\n</Message>`,
      );
      git("add", "-A");
      git("commit", "-qm", "base");
      const r = runScannerIn(root, ["--staged"]);
      expect(r.code, `stderr: ${r.stderr}`).toBe(0);
      expect(scannedCount(r)).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Scan roots: the second way this gate was narrowed
// ---------------------------------------------------------------------------

describe("phi-scan: scan roots", () => {
  it("scans test/ OUTSIDE test/fixtures/ (the roots used to stop at fixtures/)", () => {
    withSeeded([SEED_OUTSIDE_FIXTURES], () => {
      const r = runScanner([]);
      expect(r.code, `stdout: ${r.stdout}`).toBe(1);
      expect(r.stderr).toMatch(/zz-phi-scan-seed-outside/);
      expect(r.stderr).toContain(hitLine("<LastName>", NAME_RULE));
    });
  });

  it("scans scripts/ (tracked hand-written text, on the conservative pass)", () => {
    const seed = "scripts/zz-phi-scan-seed.txt";
    const ssn = [digits("900"), digits("55"), digits("0004")].join("-");
    try {
      writeFileSync(join(REPO_ROOT, seed), `contact on file ${ssn}\n`);
      const r = runScanner([]);
      expect(r.code, `stdout: ${r.stdout}`).toBe(1);
      expect(r.stderr).toMatch(/zz-phi-scan-seed\.txt/);
      expect(r.stderr).toMatch(/dashed SSN pattern/);
    } finally {
      rmSync(join(REPO_ROOT, seed), { force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Scan roots: the DECLARATION half
//
// The suite above pins WHICH roots are declared. This one pins that a declared root
// is actually there -- a different rule, and the one a denominator cannot supply.
//
// MEASURED ON `5e2b42b` in this checkout, moving `src/` (51 tracked files) aside:
// all mode printed `OK: no hits (71 file(s) scanned)` and exited 0. Replacing `src/`
// with a DANGLING symbolic link: byte-identical output, byte-identical exit. A
// regular file in its place did not even get that far -- `readdirSync` threw
// `ENOTDIR` uncaught and the process exited **1**, which this scanner's contract
// reads as "hits found".
//
// THE COUNT IS NOT THE RULE, and that is the point worth keeping. This scanner has
// printed a denominator since the collapse routes were closed, and 71 looked exactly
// as reasonable as 122. A denominator counts the roots that DID exist, so it can
// never witness one that did not.
//
// THE EXIT CODE IS DERIVED HERE, NOT PORTED. The same regular-file-root shape exits
// 2 in `hl7` (its walk wraps `readdirSync`) and 1 in `terminology`. Neither number is
// evidence about this repo, and `1` is what this repo actually did.
//
// Every case runs against a THROWAWAY repo, so no root of this checkout is ever
// moved and a parallel worker on the same tree cannot observe one missing.
// ---------------------------------------------------------------------------

describe("phi-scan: scan roots, the declaration", () => {
  /** A scratch repo with all declared roots present, and one file to scan. */
  function scratchWithCorpus(): string {
    const { root, git } = makeScratchRepo();
    writeFileSync(join(root, "test", "base.ts"), "export const ok = 1;\n");
    writeFileSync(join(root, "src", "index.ts"), "export const v = 1;\n");
    git("add", "scripts/phi-allow-list.txt", "test/base.ts", "src/index.ts");
    git("commit", "-qm", "base");
    return root;
  }

  it("CONTROL: with every declared root present, the sweep reports normally", () => {
    const root = scratchWithCorpus();
    try {
      const r = runScannerIn(root, []);
      expect(r.code, `stderr: ${r.stderr}`).toBe(0);
      expect(r.stdout).toMatch(/OK: no hits/);
      // The control is only worth anything if it proves the roots were READ.
      expect(scannedCount(r)).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES a declared root that does not exist, rather than skipping it", () => {
    const root = scratchWithCorpus();
    try {
      rmSync(join(root, "src"), { recursive: true, force: true });
      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout}`).toBe(2);
      expect(r.stderr).toMatch(/declared scan root could not be enumerated/);
      expect(r.stderr).toMatch(/- src\/ does not exist/);
      expect(r.stdout).not.toMatch(/OK/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a MISSING root even though the OTHER roots still have files to scan", () => {
    // The discriminator against `enforceObservation`: that rule only fires when the
    // target set is EMPTY. Here it is not, so the pre-fix sweep had a real corpus, a
    // real denominator, and nothing at all that looked wrong.
    const root = scratchWithCorpus();
    try {
      rmSync(join(root, "src"), { recursive: true, force: true });
      const r = runScannerIn(root, []);
      expect(r.code).toBe(2);
      // Not the empty-target-set message: this is its own rule.
      expect(r.stderr).not.toMatch(/A scan of nothing is not a pass/);
      expect(r.stderr).toMatch(/broken promise/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES a declared root that is a DANGLING symbolic link, and never names its target", () => {
    // The sharpest shape: `existsSync` FOLLOWS the link and answers false, so `walk`
    // returned before `readdirSync` and the non-regular-entry refusal never fired --
    // that rule only classifies entries found INSIDE a root.
    const root = scratchWithCorpus();
    // A synthetic target path of the shape a real leak would have: the reason a
    // refusal must never echo a link target is that the target is itself a PHI
    // surface. Nothing is ever created at this path.
    const target = "../zz-synthetic-431146/Kowalczyk-Aleksandra-19700101.txt";
    try {
      rmSync(join(root, "src"), { recursive: true, force: true });
      symlinkSync(target, join(root, "src"));
      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout}`).toBe(2);
      expect(r.stderr).toMatch(/- src\/ is a symbolic link, not a directory/);
      expect(r.stdout).not.toMatch(/OK/);
      // The whole point of the closed-set kind token.
      expect(`${r.stdout}${r.stderr}`).not.toMatch(/Kowalczyk/);
      expect(`${r.stdout}${r.stderr}`).not.toMatch(/zz-synthetic-431146/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES a declared root that is a regular file, with exit 2 rather than an uncaught throw", () => {
    // Pre-fix this was an uncaught `ENOTDIR` and exit 1 -- "hits found" in this
    // scanner's own contract, for a run that never scanned anything.
    const root = scratchWithCorpus();
    try {
      rmSync(join(root, "src"), { recursive: true, force: true });
      writeFileSync(join(root, "src"), "not a directory\n");
      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout}`).toBe(2);
      expect(r.stderr).toMatch(/- src\/ is a regular file, not a directory/);
      expect(r.stderr).not.toMatch(/ENOTDIR/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names EVERY broken root, not just the first", () => {
    // The same principle `refuseUnscannable` states sixty lines above the root check:
    // a developer who has to re-run the gate once per offender learns to distrust it.
    const root = scratchWithCorpus();
    try {
      rmSync(join(root, "src"), { recursive: true, force: true });
      rmSync(join(root, "test"), { recursive: true, force: true });
      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout}`).toBe(2);
      expect(r.stderr).toMatch(/2 declared scan roots could not be enumerated/);
      expect(r.stderr).toMatch(/- src\/ does not exist/);
      expect(r.stderr).toMatch(/- test\/ does not exist/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES a root that is a symbolic link to a REAL directory, not only a dangling one", () => {
    // The contested half of the decision, and it was pinned by nothing. A refactor to
    // `statSync().isDirectory()` re-opens exactly this route -- walking bytes the
    // enumeration does not control and git does not carry -- with every other case
    // still green. Base behaviour was a clean report over the linked tree.
    const root = scratchWithCorpus();
    try {
      const real = join(root, "zz-real-src-431146");
      mkdirSync(real, { recursive: true });
      writeFileSync(join(real, "index.ts"), "export const v = 1;\n");
      rmSync(join(root, "src"), { recursive: true, force: true });
      symlinkSync(real, join(root, "src"));
      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout}`).toBe(2);
      expect(r.stderr).toMatch(/- src\/ is a symbolic link, not a directory/);
      // Same rule as the dangling case: the kind token, never the other side.
      expect(`${r.stdout}${r.stderr}`).not.toMatch(/zz-real-src-431146/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES an unreadable allow-list with exit 2, not the exit 1 that reads as hits", (ctx) => {
    const root = scratchWithCorpus();
    const allow = join(root, "scripts", "phi-allow-list.txt");
    try {
      chmodSync(allow, 0o000);
      // Running as root defeats the mode bits entirely, so the case cannot be
      // exercised. SKIP rather than return: a test that reports PASS over something
      // it never ran is the exact shape this whole suite exists to refuse.
      if (canStillRead(allow)) {
        ctx.skip();
        return;
      }
      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout}`).toBe(2);
      expect(r.stderr).toMatch(/allow-list at .* could not be read/);
    } finally {
      chmodSync(allow, 0o644);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES an unreadable override log with exit 2, not the exit 1 that reads as hits", (ctx) => {
    // The third instance of the shape, next door to the allow-list twin and missed by
    // the first survey of this class.
    const root = scratchWithCorpus();
    const log = join(root, "phi-scan-overrides.md");
    try {
      chmodSync(log, 0o000);
      if (canStillRead(log)) {
        ctx.skip();
        return;
      }
      const r = runScannerIn(root, ["--allow-fixture", "src/index.ts"]);
      expect(r.code, `stdout: ${r.stdout}`).toBe(2);
      expect(r.stderr).toMatch(/override log at .* could not be read/);
    } finally {
      chmodSync(log, 0o644);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES an unreadable root directory with exit 2, not the exit 1 that reads as hits", (ctx) => {
    const root = scratchWithCorpus();
    const src = join(root, "src");
    try {
      chmodSync(src, 0o000);
      if (canStillList(src)) {
        ctx.skip();
        return;
      }
      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout}`).toBe(2);
      expect(r.stderr).toMatch(/could not list src \(EACCES\)/);
    } finally {
      chmodSync(src, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("STILL does not certify OBSERVATION on its own: the emptied root is caught downstream, not here", () => {
    // THIS TEST WAS FLIPPED DELIBERATELY, AND THE ARGUMENT MATTERS MORE THAN THE
    // ASSERTION. Its previous form asserted exit 0 and `OK: no hits` on an emptied
    // root, pinning the residual as a LIVE FACT so that closing it would redden here
    // rather than pass unnoticed. It has now gone red on purpose: the residual is
    // CLOSED by the reconciliation rule, and the suite below is where that rule is
    // pinned. Measured in a local clone at `16c2fea`: emptying `src/` printed
    // `OK: no hits (71 file(s) scanned)` and exited 0 with 51 tracked files unopened;
    // the same tree now exits 2 and names all 51.
    //
    // WHAT THE FLIP MUST NOT BE READ AS: it is NOT a claim that `walkRoot` grew
    // stronger. It did not change at all, and it still certifies EXISTENCE and
    // ENUMERABILITY only. An empty directory enumerates perfectly and always will.
    // That is why this case is asserted here as "not MY rule's message": if a future
    // refactor ever moves the emptied-root answer back INTO the root check, this goes
    // red and forces the reader back to the distinction rather than letting one rule
    // quietly absorb the other.
    const root = scratchWithCorpus();
    try {
      rmSync(join(root, "src", "index.ts"), { force: true });
      const r = runScannerIn(root, []);
      expect(r.code, `stderr: ${r.stderr}`).toBe(2);
      // The root itself is present and enumerable, so the ROOT refusal must stay
      // silent. The corpus refusal is the one that fires. Keyed on `refuseRoots`'s
      // own signature phrases rather than on the words "declared scan root", which
      // the corpus refusal legitimately uses to explain the distinction.
      expect(r.stderr).not.toMatch(/could not be enumerated/);
      expect(r.stderr).not.toMatch(/broken promise/);
      expect(r.stderr).toMatch(/never opened by the sweep/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Observation, not existence: reconciling the sweep against `git ls-files`
//
// The suite above pins that every declared root EXISTS and can be ENUMERATED. This
// one pins the different question a denominator can never answer: was anything
// actually OPENED under one?
//
// MEASURED in a local clone of this repo at `16c2fea`, with the root check already
// in place and passing. Healthy control: `OK: no hits (122 file(s) scanned)`, exit 0.
// `src/` emptied (directory present, 51 tracked files gone from disk):
// `OK: no hits (71 file(s) scanned)`, exit 0. `src/telecom/` deleted alone:
// `OK: no hits (105 file(s) scanned)`, exit 0, 17 unopened. Every one of those roots
// existed, so every one of them passed the check above.
//
// THE DENOMINATOR IS NOT THE RULE, AND THIS REPO'S OWN REFUTER REFUTED THE IDEA THAT
// IT COULD BE. 71 next to a healthy 122 is not a number that looks wrong: a count
// counts the files that WERE found, so it cannot witness the ones that were not. The
// remedy therefore cannot be a better count. It has to be a comparison against a
// statement of the corpus that does NOT come from the walk, and `git ls-files` is
// exactly that: the walk reads directory entries, git reads the index, and emptying
// a directory on disk moves only the first. A rule that recomputed the expected set
// from the walk would agree with the walk forever, which is why the negative control
// below is the load-bearing test in this file and not a formality.
//
// EXIT CODES ARE DERIVED HERE, NEVER PORTED. Both new refusals exit 2 because that is
// what THIS scanner's contract reserves for "the run is not evidence"; measured
// pre-fix, both shapes exited 0 with an `OK` line, which is worse than either 1 or 2.
// ---------------------------------------------------------------------------

describe("phi-scan: observation, not existence", () => {
  /** A scratch repo whose tracked corpus spans two scan roots. */
  function scratchTracked(): { root: string; git: (...a: string[]) => string } {
    const { root, git } = makeScratchRepo();
    mkdirSync(join(root, "src", "telecom"), { recursive: true });
    writeFileSync(join(root, "src", "index.ts"), "export const v = 1;\n");
    writeFileSync(join(root, "src", "telecom", "parse.ts"), "export const p = 1;\n");
    writeFileSync(join(root, "src", "telecom", "build.ts"), "export const b = 1;\n");
    writeFileSync(join(root, "test", "base.ts"), "export const ok = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    return { root, git };
  }

  it("CONTROL: with the corpus intact the sweep passes and its denominator covers it", () => {
    const { root, git } = scratchTracked();
    try {
      const r = runScannerIn(root, []);
      expect(r.code, `stderr: ${r.stderr}`).toBe(0);
      expect(r.stdout).toMatch(/OK: no hits/);
      // The control is worth nothing unless it proves the tracked files were READ.
      // Derived from git, not restated as a literal, so adding a file to
      // `scratchTracked` cannot silently loosen it.
      const trackedInScope = git("ls-files")
        .split("\n")
        .filter((p) => p.length > 0 && !p.toLowerCase().endsWith(".md"));
      expect(scannedCount(r)).toBeGreaterThanOrEqual(trackedInScope.length);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES an EMPTIED root: present, enumerable, and nothing under it observed", () => {
    // The headline shape. `src/` is still a real directory, so `walkRoot` is happy and
    // the other roots go on supplying a plausible denominator.
    const { root } = scratchTracked();
    try {
      rmSync(join(root, "src", "index.ts"), { force: true });
      rmSync(join(root, "src", "telecom"), { recursive: true, force: true });
      expect(existsSync(join(root, "src"))).toBe(true);

      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout}`).toBe(2);
      expect(r.stdout).not.toMatch(/OK/);
      expect(r.stderr).toMatch(/3 tracked in-scope files were never opened by the sweep/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES a root missing only a SUBTREE, which is not a root-level fact at all", () => {
    // Measured at 17 unopened files in the real repo (`src/telecom/`). Nothing about
    // the root set changed, so no rule that inspects `SCAN_ROOTS` can see this.
    const { root } = scratchTracked();
    try {
      rmSync(join(root, "src", "telecom"), { recursive: true, force: true });
      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout}`).toBe(2);
      expect(r.stderr).toMatch(/2 tracked in-scope files were never opened/);
      expect(r.stderr).toMatch(/- src\/telecom\/build\.ts/);
      expect(r.stderr).toMatch(/- src\/telecom\/parse\.ts/);
      // Still not the root rule: `src/` itself is intact.
      expect(r.stderr).not.toMatch(/could not be enumerated/);
      expect(r.stderr).not.toMatch(/broken promise/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("NEGATIVE CONTROL: the expected set comes from the INDEX, not from the walk", () => {
    // THE TEST THIS SUITE EXISTS FOR. A rule that derived what it expects from the
    // same enumeration it is checking would agree with that enumeration forever and
    // pass every case above while proving nothing. So: two runs, the SAME missing
    // file on disk, differing ONLY in whether git tracks it. Tracked and gone must
    // refuse; untracked and gone must pass. If the rule were walk-derived, both would
    // pass, and if it ignored tracking entirely, both would refuse.
    const { root, git } = scratchTracked();
    try {
      const untracked = join(root, "src", "scratch-note.ts");
      writeFileSync(untracked, "export const n = 1;\n");
      // Present and untracked: observed, and expected by nobody.
      const present = runScannerIn(root, []);
      expect(present.code, `stderr: ${present.stderr}`).toBe(0);

      // Gone and UNTRACKED: no refusal, because the index never claimed it.
      rmSync(untracked, { force: true });
      const goneUntracked = runScannerIn(root, []);
      expect(goneUntracked.code, `stderr: ${goneUntracked.stderr}`).toBe(0);

      // The same file, byte-identical, gone the same way, but TRACKED first.
      writeFileSync(untracked, "export const n = 1;\n");
      git("add", "src/scratch-note.ts");
      git("commit", "-qm", "track it");
      rmSync(untracked, { force: true });
      const goneTracked = runScannerIn(root, []);
      expect(goneTracked.code, `stdout: ${goneTracked.stdout}`).toBe(2);
      expect(goneTracked.stderr).toMatch(/- src\/scratch-note\.ts/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names EVERY unobserved file rather than a sample of them", () => {
    // Same principle `refuseRoots` and `refuseUnscannable` both state: a developer who
    // has to re-run the gate to see the rest of the list learns to distrust it. The
    // list is bounded by the corpus, not by `SCAN_ROOTS`, so it can be long, and that
    // length is the honest shape of the failure.
    const { root, git } = scratchTracked();
    try {
      for (let i = 0; i < 12; i += 1) {
        writeFileSync(join(root, "src", `mod-${String(i)}.ts`), `export const m = ${String(i)};\n`);
      }
      git("add", "-A");
      git("commit", "-qm", "more");
      for (let i = 0; i < 12; i += 1) rmSync(join(root, "src", `mod-${String(i)}.ts`));

      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout}`).toBe(2);
      expect(r.stderr).toMatch(/12 tracked in-scope files were never opened/);
      for (let i = 0; i < 12; i += 1) {
        expect(r.stderr).toContain(`- src/mod-${String(i)}.ts`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("EXEMPTS a tracked markdown file, because the READ predicate is what is being asked about", () => {
    // `isScannable`, not `isUnderScanRoot`, and this is the one rule where the read
    // predicate is the correct one: the question is literally "was this file read?",
    // and a `.md` is exempt from the read by a documented decision. Demanding it be
    // observed would refuse every healthy run in this repo.
    const { root, git } = scratchTracked();
    try {
      writeFileSync(join(root, "test", "notes.md"), "# notes\n");
      git("add", "-A");
      git("commit", "-qm", "notes");
      rmSync(join(root, "test", "notes.md"), { force: true });

      const r = runScannerIn(root, []);
      expect(r.code, `stderr: ${r.stderr}`).toBe(0);
      expect(r.stdout).toMatch(/OK: no hits/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("EXEMPTS an --allow-fixture path, and the COMPLETENESS RULE refuses it instead", () => {
    // THE OLD REASON FOR THIS EXEMPTION IS RETRACTED, and this case is what pins the
    // new one. It used to read "an override is a reviewed, logged subtraction, so it
    // is accounted for", and it asserted exit 0; a reviewed decision not to look is
    // still not a look, and the run now refuses. What it does NOT do is refuse HERE:
    // this rule's remedy is "restore the working tree", which is advice about a file
    // sitting right there. The exemption survives only because the completeness rule
    // answers the same cell with a message that fits it.
    const { root } = scratchTracked();
    try {
      writeFileSync(
        join(root, "phi-scan-overrides.md"),
        "# phi-scan bypass log\n\n## Entries\n\n### src/index.ts\n\n",
      );
      const r = runScannerIn(root, ["--allow-fixture", "src/index.ts"]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stdout).not.toMatch(/OK: no hits/);
      expect(r.stderr).toMatch(/enumerated and never read/);
      expect(r.stderr).toContain("- src/index.ts");
      expect(r.stderr).not.toMatch(/never opened by the sweep/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES an --allow-fixture path the working tree no longer holds, as INERT", () => {
    // The other half of the cell map, and the reason deleting the exemption above
    // would have bought nothing. The file is tracked and gone from disk, so the walk
    // never enumerates it: there is no difference for the completeness rule to take,
    // and the flag names a path this run does not enumerate. `enforceObservation`
    // refuses it before a byte is read, with the remedy that actually fits (check the
    // path, drop the log entry).
    const { root, git } = scratchTracked();
    try {
      writeFileSync(
        join(root, "phi-scan-overrides.md"),
        "# phi-scan bypass log\n\n## Entries\n\n### src/index.ts\n\n",
      );
      rmSync(join(root, "src", "index.ts"), { force: true });
      expect(git("ls-files")).toMatch(/src\/index\.ts/);

      const r = runScannerIn(root, ["--allow-fixture", "src/index.ts"]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stdout).not.toMatch(/OK: no hits/);
      expect(r.stderr).toMatch(/matched no scanned file/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does NOT refuse over a gitignored file that was FORCE-ADDED (tracked wins, both ways)", () => {
    // The false-REFUSAL direction, and the one that would bite a real repo rather
    // than a test. The walk drops a gitignored entry, and `git ls-files` lists a
    // force-added one, so if those two disagreed this rule would refuse on every
    // healthy run that has such a file. They do not disagree, because
    // `git check-ignore` is INDEX-AWARE and does not report a tracked path as
    // ignored: measured here, `git check-ignore src/generated.ts` prints nothing and
    // the file is scanned. The sibling test above pins the same index-awareness for a
    // symlink; this pins that THIS rule depends on it too, so a refactor to
    // `--no-index` reddens in both places rather than one.
    const { root, git } = scratchTracked();
    try {
      writeFileSync(join(root, ".gitignore"), "src/generated.ts\n");
      writeFileSync(join(root, "src", "generated.ts"), "export const g = 1;\n");
      git("add", ".gitignore");
      git("add", "-f", "src/generated.ts");
      git("commit", "-qm", "forced");
      expect(git("ls-files")).toMatch(/src\/generated\.ts/);

      const r = runScannerIn(root, []);
      expect(r.code, `stderr: ${r.stderr}`).toBe(0);
      expect(r.stderr).not.toMatch(/never opened by the sweep/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CATCHES a file hidden by a skip-worktree bit, which `git status` reports as CLEAN", () => {
    // The sharpest argument for reading the INDEX rather than the status, and it is
    // why the refusal's remedy line does not tell the reader to run `git status`.
    // Measured: with `skip-worktree` set and the file removed, `git status --short`
    // prints NOTHING about it, so a human, a hook, or a status-based gate sees a clean
    // tree while the bytes are gone. `git ls-files` still lists it, so this rule still
    // refuses. A sparse checkout behaves the same way (measured at 42 files).
    const { root, git } = scratchTracked();
    try {
      git("update-index", "--skip-worktree", "src/index.ts");
      rmSync(join(root, "src", "index.ts"), { force: true });
      // The precondition IS the finding: without this the test proves nothing about
      // why the index is the right source.
      expect(git("status", "--short")).not.toMatch(/src\/index\.ts/);

      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout}`).toBe(2);
      expect(r.stderr).toMatch(/- src\/index\.ts/);
      // The remedy must not send the reader to a command that will show them nothing.
      expect(r.stderr).toMatch(/git status MAY NOT show them/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES all mode outright when git cannot say what is tracked (fail closed)", () => {
    // Without an independent statement of the corpus there is nothing to reconcile
    // against, so the sweep cannot show it covered one. Leaving it un-reconciled would
    // mean an unanswerable git silently switches this rule off and restores the exact
    // false green it closes. MEASURED on the pre-fix scanner in a clone with `.git`
    // moved aside: `OK: no hits`, exit 0. NO DENOMINATOR IS QUOTED for this shape:
    // with `.git` gone `git check-ignore` cannot answer either, so the count moves
    // with whatever ignored files happen to be on disk. The exit code is the fact.
    const { root } = scratchTracked();
    try {
      rmSync(join(root, ".git"), { recursive: true, force: true });
      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout}`).toBe(2);
      expect(r.stdout).not.toMatch(/OK/);
      expect(r.stderr).toMatch(/git could not say which files are tracked/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does NOT reconcile in --staged or paths mode, which claim no corpus", () => {
    // Neither mode asserts it covered the tree: `staged` is bounded by the index diff
    // and `paths` by argv. Reconciling them would refuse every ordinary pre-commit
    // run, and a gate that cries wolf gets bypassed.
    const { root, git } = scratchTracked();
    try {
      rmSync(join(root, "src", "telecom"), { recursive: true, force: true });
      // The tree is now in the exact state that refuses in all mode.
      expect(runScannerIn(root, []).code).toBe(2);

      const staged = runScannerIn(root, ["--staged"]);
      expect(staged.code, `stderr: ${staged.stderr}`).toBe(0);
      const paths = runScannerIn(root, ["src/index.ts"]);
      expect(paths.code, `stderr: ${paths.stderr}`).toBe(0);
      expect(scannedCount(paths)).toBe(1);
      expect(git("ls-files").length).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never echoes file CONTENTS in the refusal, only committed path names", () => {
    // A diagnostic about a PHI leak is itself a PHI surface. The refusal is built
    // from `git ls-files` output alone, so it cannot carry a byte of any file, and
    // this pins that rather than trusting the construction.
    const { root, git } = scratchTracked();
    try {
      writeFileSync(join(root, "src", "leak.xml"), VIOLATOR);
      git("add", "-A");
      git("commit", "-qm", "leaky");
      rmSync(join(root, "src", "leak.xml"), { force: true });

      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout}`).toBe(2);
      expect(r.stderr).toMatch(/- src\/leak\.xml/);
      expect(`${r.stdout}${r.stderr}`).not.toMatch(/Anderson/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Unmerged index entries: the `--diff-filter` polarity paying for itself again
// ---------------------------------------------------------------------------

describe("phi-scan --staged: unmerged entries", () => {
  it("REFUSES an unmerged (U) entry rather than enumerating past it", () => {
    // `--diff-filter=d` INCLUDES `U`, the raw record carries destination mode
    // `000000`, and there is no stage-0 blob to read. An allow-list of status letters
    // (`AM`, `AMT`) drops it silently instead, which is the polarity lesson.
    const { root, git } = makeScratchRepo();
    try {
      const f = "test/fixtures/script/conflict.xml";
      writeFileSync(join(root, f), "<Message><A>base</A></Message>\n");
      git("add", "scripts/phi-allow-list.txt", f);
      git("commit", "-qm", "base");
      git("checkout", "-q", "-b", "other");
      writeFileSync(join(root, f), "<Message><A>other</A></Message>\n");
      git("commit", "-qam", "other");
      git("checkout", "-q", "-");
      writeFileSync(join(root, f), "<Message><A>mainside</A></Message>\n");
      git("commit", "-qam", "mainside");
      git("merge", "other");

      const r = runScannerIn(root, ["--staged"]);
      expect(r.code, `stdout: ${r.stdout}`).toBe(2);
      expect(r.stderr).toMatch(/conflict\.xml/);
      expect(r.stderr).toMatch(/no stage-0 blob/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Enumeration TOCTOU (PHI-SCAN-ENUMERATE-THEN-READ-CLASS)
//
// All mode lists every scan root, then reads each file. A file deleted inside that
// window threw `ENOENT` and refused the WHOLE sweep with exit 2. The transient is
// in-tree here rather than hypothetical: `SCAN_ROOTS` includes `scripts/`, and the
// `scan roots` suite above writes `scripts/zz-phi-scan-seed.txt` (plus two under
// `test/`) and removes them again, so a concurrent all-mode sweep on the same
// checkout enumerates a file that may not survive to the read.
//
// THE TECHNIQUE: no sleep, no real build. The scanner runs `git` (check-ignore,
// then ls-files) AFTER the walk and BEFORE the first read, so a `git` shim placed
// first on `PATH` is a deterministic hook into exactly that gap: it deletes the
// decoy, then execs the real git. The shim is a file exec'd through PATH, not a
// shell-form spawn from this suite.
//
// Every case runs against a THROWAWAY repo (the scanner treats its cwd as
// REPO_ROOT), so no decoy is ever written into this checkout and a parallel worker
// cannot see one.
//
// The one branch NOT pinned here is a tolerated file written BACK before the
// post-sweep re-check: nothing in the scanner calls git after the reads, so there
// is no deterministic hook there, and the only reproductions found are
// timing-dependent (a backgrounded re-create against a deliberately large tree).
// A load-sensitive sleep in the suite guarding a load-dependent race is the failure
// this defect teaches, so it stays unpinned.
//
// DO NOT read that as low stakes, and an earlier draft of this comment did. It said
// a regression there "can only turn a tolerated skip back into the refusal this
// block already pins". It cannot: with the `back` block deleted, the same input
// that refuses (exit 2, "vanished mid-scan and is present again") instead prints
// `OK: no hits` and exits 0, with the file on disk and its bytes never read. That
// branch is a LOAD-BEARING, UNGUARDED bound. If you touch it, drive it by hand.
// ---------------------------------------------------------------------------

/** The decoy path: the exact shape this repo's own suite writes under `scripts/`. */
const DECOY = "scripts/zz-phi-scan-seed.txt";

/** Absolute path of the real `git`, resolved from PATH without a subprocess. */
function realGit(): string {
  for (const entry of (process.env["PATH"] ?? "").split(":")) {
    if (entry.length === 0) continue;
    const candidate = join(entry, "git");
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("git not found on PATH");
}

/** A directory holding a `git` that runs `pre` (a line of `sh`) before the real git. */
function gitShim(pre: string, shimRoot: string): string {
  mkdirSync(shimRoot, { recursive: true });
  writeFileSync(join(shimRoot, "git"), `#!/bin/sh\n${pre}\nexec '${realGit()}' "$@"\n`, {
    mode: 0o755,
  });
  return shimRoot;
}

/** Run the scanner in `cwd`, optionally with a shim dir first on PATH. */
function runScannerShimmed(
  cwd: string,
  shimDir: string | null,
  extraEnv?: NodeJS.ProcessEnv,
): RunResult {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
  if (shimDir !== null) env["PATH"] = `${shimDir}:${process.env["PATH"] ?? ""}`;
  const r = spawnSync(TSX_BIN, [SCANNER_PATH], { cwd, encoding: "utf8", shell: false, env });
  return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

describe("phi-scan: enumeration TOCTOU", () => {
  it("tolerates an UNTRACKED file gone between enumeration and read, and reports it", () => {
    const { root, git } = makeScratchRepo();
    try {
      // A non-empty tracked set is the precondition for any tolerance at all.
      writeFileSync(join(root, "test", "base.ts"), "export const ok = 1;\n");
      git("add", "scripts/phi-allow-list.txt", "test/base.ts");
      git("commit", "-qm", "base");
      writeFileSync(join(root, DECOY), "contact on file\n");

      // Differential: the same tree, once with the decoy surviving the sweep.
      const control = runScannerShimmed(root, null);
      expect(control.code, `stderr: ${control.stderr}`).toBe(0);

      const r = runScannerShimmed(
        root,
        gitShim(`rm -f '${join(root, DECOY)}'`, join(root, "shim")),
      );
      expect(r.code, `stderr: ${r.stderr}`).toBe(0);
      expect(r.stdout).toMatch(/OK: no hits/);
      // Never silent: the skip is named, with the file that went away.
      expect(r.stderr).toMatch(/skipped 1 untracked file\(s\) gone between enumeration and read/);
      expect(r.stderr).toContain(DECOY);
      // ...and the COMPLETENESS RULE stays silent, because this is its one exception.
      // A tolerated vanish IS a target enumerated and never read, so the two rules
      // meet exactly here and the exception is asserted rather than assumed.
      expect(r.stderr).not.toMatch(/enumerated and never read/);
      // ...and never counted: a file nothing was read from is not in the denominator
      // an `OK` is read against.
      expect(scannedCount(r)).toBe(scannedCount(control) - 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still REFUSES when a TRACKED file vanishes in the same window", () => {
    // The committed corpus is what the gate promises to have observed, so a tracked
    // file that cannot be read is an incomplete scan, never a transient.
    const { root, git } = makeScratchRepo();
    try {
      const doomed = join(root, "test", "base.ts");
      writeFileSync(doomed, "export const ok = 1;\n");
      git("add", "scripts/phi-allow-list.txt", "test/base.ts");
      git("commit", "-qm", "base");

      const r = runScannerShimmed(root, gitShim(`rm -f '${doomed}'`, join(root, "shim")));
      expect(r.code, `stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toMatch(/could not read test\/base\.ts/);
      expect(r.stderr).toMatch(/ENOENT/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still REFUSES a non-ENOENT read failure on an untracked file", () => {
    // Replaced by a directory rather than deleted: EISDIR is a scan that FAILED, not
    // a file that went away, so the tolerance must not swallow it.
    const { root, git } = makeScratchRepo();
    try {
      writeFileSync(join(root, "test", "base.ts"), "export const ok = 1;\n");
      git("add", "scripts/phi-allow-list.txt", "test/base.ts");
      git("commit", "-qm", "base");
      const decoy = join(root, DECOY);
      writeFileSync(decoy, "contact on file\n");

      const shim = gitShim(`rm -f '${decoy}'\nmkdir -p '${decoy}'`, join(root, "shim"));
      const r = runScannerShimmed(root, shim);
      expect(r.code, `stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toMatch(/could not read/);
      expect(r.stderr).toMatch(/EISDIR/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES the tolerance outright when git cannot say what is tracked", () => {
    // Fail closed: with no tracked set there is no way to tell a transient from
    // committed content, so nothing is tolerated.
    const { root } = makeScratchRepo();
    try {
      rmSync(join(root, ".git"), { recursive: true, force: true });
      const decoy = join(root, DECOY);
      writeFileSync(decoy, "contact on file\n");

      const shim = gitShim(`rm -f '${decoy}'`, join(root, "shim"));
      const r = runScannerShimmed(root, shim, { GIT_CEILING_DIRECTORIES: tmpdir() });
      expect(r.code, `stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toMatch(/could not read/);
      expect(r.stderr).toMatch(/ENOENT/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES the tolerance when git answers with an EMPTY tracked set", () => {
    // `git ls-files` exits 0 with no output for a repo whose index is empty or
    // removed. An empty set would make EVERY file untracked, which is the one state
    // in which the tracked-file bound silently stops existing, so it counts as no
    // answer. (A CORRUPT index exits 128 and is caught as an error already.)
    const { root } = makeScratchRepo();
    try {
      // makeScratchRepo inits git and commits nothing: the index is genuinely empty.
      const decoy = join(root, DECOY);
      writeFileSync(decoy, "contact on file\n");

      const shim = gitShim(`rm -f '${decoy}'`, join(root, "shim"));
      const r = runScannerShimmed(root, shim);
      expect(r.code, `stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toMatch(/could not read/);
      expect(r.stderr).toMatch(/ENOENT/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES an all-mode sweep that OBSERVED no files, even though it enumerated one", () => {
    // The read-side twin of `enforceObservation`: tolerating a vanished file must
    // never be able to decay into a clean report of a tree nothing was read from.
    // The only in-scope file is untracked and is deleted inside the window, so the
    // target set is non-empty (the pre-read invariant passes) and the observed count
    // is zero. The tracked set is non-empty via a file OUTSIDE the scan roots, so the
    // tolerance is live rather than switched off.
    const { root, git } = makeScratchRepo();
    try {
      git("add", "phi-scan-overrides.md");
      git("commit", "-qm", "base");
      const allowList = join(root, "scripts", "phi-allow-list.txt");

      // The allow-list is loaded BEFORE enumeration, so deleting it in the window
      // costs the read, not the load.
      const shim = gitShim(`rm -f '${allowList}'`, join(root, "shim"));
      const r = runScannerShimmed(root, shim);
      expect(r.code, `stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toMatch(/observed no files/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still refuses an EMPTY TARGET SET before any read, with its own message", () => {
    // The pre-read invariant is untouched and DISTINCT from the one above: here the
    // enumeration itself comes back empty, so the run refuses before any read and
    // says so in its own words. The two must not collapse into each other.
    const { root } = makeScratchRepo();
    try {
      writeFileSync(join(root, ".gitignore"), "*\n");
      const r = runScannerShimmed(root, null);
      expect(r.code, `stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toMatch(/no files to scan under src, test, scripts/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still CATCHES a violator in an untracked file that does NOT vanish", () => {
    // The tolerance is about a file that is GONE, never about untracked files.
    const { root, git } = makeScratchRepo();
    try {
      git("add", "scripts/phi-allow-list.txt");
      git("commit", "-qm", "base");
      writeFileSync(join(root, "test", "leak.xml"), VIOLATOR);

      const r = runScannerShimmed(root, null);
      expect(r.code, `stderr: ${r.stderr}`).toBe(1);
      expect(r.stderr).toContain(hitLine("<LastName>", NAME_RULE));
      expect(r.stderr).toMatch(/leak\.xml/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Non-regular entries under a scan root (PHI-SCAN-SYMLINK-BLIND-ON-BOTH-ROUTES)
//
// A symbolic link under a scan root pointing at a PHI-bearing file read CLEAN on
// BOTH enumerating routes, by two different mechanisms:
//   - `walk()` enumerates `Dirent.isFile()`, an lstat answer, so a link is neither
//     a file nor a directory and fell out of the loop with no branch of its own;
//     `isDirectory()` is false for a LINKED DIRECTORY too, so a subtree went the
//     same way.
//   - `--staged` reads content with `git show :<path>`, and git stores a link as
//     its TARGET PATH under mode 120000, so that route scanned the path text.
//
// MEASURED ON `6c901e8`: with a name-bearing synthetic SCRIPT payload written
// OUTSIDE the scan roots and a link to it under `test/fixtures/script/`, all mode
// printed `OK: no hits (2 file(s) scanned)` and exited 0, `--staged` printed
// `OK: no hits (1 file(s) scanned)` and exited 0, and naming the link explicitly
// exited 1 with both name hits.
//
// The payload here is NAME-BEARING on purpose: a link to an empty or shapeless
// file would make every case below pass for the wrong reason. The TARGET FILENAME
// also carries the synthetic surname, which is what lets these tests assert the
// refusal never echoes the link target -- working-tree text that can itself carry
// PHI.
//
// Every case runs against a THROWAWAY repo (the scanner treats its cwd as the repo
// root) except the one explicitly marked as seeding this checkout, which is there
// because a violator an all-mode scan never enumerates proves nothing.
// ---------------------------------------------------------------------------

/** A name-bearing synthetic SCRIPT payload. Two allow-list misses: surname + given. */
const LINKED_PAYLOAD =
  `<?xml version="1.0" encoding="UTF-8"?>
<Message xmlns="http://www.ncpdp.org/schema/SCRIPT" version="2017071">
  <Body><NewRx><Patient><HumanPatient><Name><LastName>Kowalczyk</LastName>` +
  `<FirstName>Marguerite</FirstName></Name></HumanPatient></Patient></NewRx></Body>
</Message>`;

/**
 * The surname in the payload and in the link target's filename. It must never reach
 * the output: a hit names the place and the rule, and a refusal names the entry.
 */
const PAYLOAD_TOKEN = "Kowalczyk";

/**
 * Write `LINKED_PAYLOAD` outside `root`'s scan roots, under a filename that itself
 * carries the synthetic surname, and return its path. The name in the FILENAME is
 * what makes "the refusal never echoes the target" a real assertion.
 */
function writeLinkedPayload(root: string): string {
  const outside = join(root, "outside");
  mkdirSync(outside, { recursive: true });
  const target = join(outside, `zz-${PAYLOAD_TOKEN.toLowerCase()}-marguerite.xml`);
  writeFileSync(target, LINKED_PAYLOAD);
  return target;
}

/**
 * A tracked regular file under `src/`, so a scratch repo has a non-empty corpus that
 * is not the entry under test. `makeScratchRepo` creates `scripts/` and
 * `test/fixtures/script/` only, so `src/` is made here.
 */
function seedRegularSrc(root: string): void {
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "base.ts"), "export const ok = 1;\n");
}

/** Run the scanner in `cwd` with `shimDir` first on PATH, passing `args`. */
function runScannerShimmedWith(cwd: string, shimDir: string, args: string[]): RunResult {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${shimDir}:${process.env["PATH"] ?? ""}`,
  };
  const r = spawnSync(TSX_BIN, [SCANNER_PATH, ...args], {
    cwd,
    encoding: "utf8",
    shell: false,
    env,
  });
  return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

describe("phi-scan: a non-regular entry under a scan root refuses the scan", () => {
  it("all mode REFUSES a symlink, after proving the payload behind it IS detectable", () => {
    const { root, git } = makeScratchRepo();
    try {
      const target = writeLinkedPayload(root);
      const link = "test/fixtures/script/leak.xml";
      symlinkSync(target, join(root, link));
      seedRegularSrc(root);
      git("add", "-A");
      git("commit", "-qm", "base");

      // NON-VACUOUS BY FIXTURE: name the link and the scanner reads THROUGH it
      // (explicit-paths mode is deliberately unchanged), so the bytes on the other
      // side are exactly the bytes this gate exists to catch.
      const named = runScannerIn(root, [link]);
      expect(named.code, `stderr: ${named.stderr}`).toBe(1);
      expect(named.stderr).toContain(hitLine("<LastName>", NAME_RULE));
      expect(named.stderr).toContain(hitLine("<FirstName>", NAME_RULE));

      // ...and the route that enumerates on its own now refuses instead of
      // reporting OK over a file it never opened. Exit 0 here is the base defect.
      const all = runScannerIn(root, []);
      expect(all.code, `stdout: ${all.stdout} stderr: ${all.stderr}`).toBe(2);
      expect(all.stderr).toContain(link);
      expect(all.stderr).toMatch(/a symbolic link/);

      // THE REFUSAL NEVER ECHOES THE LINK TARGET. The target path is working-tree
      // text and can itself carry PHI; here it carries the synthetic surname, so
      // this assertion is observable rather than a promise.
      expect(`${all.stdout}${all.stderr}`.toLowerCase()).not.toContain(PAYLOAD_TOKEN.toLowerCase());
      expect(`${all.stdout}${all.stderr}`).not.toContain("outside/");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("all mode REFUSES a LINKED DIRECTORY, which took a whole subtree with it", () => {
    // `isDirectory()` is false for a link to a directory, so the recursion never
    // descended and every file under it was invisible, not just one.
    const { root, git } = makeScratchRepo();
    try {
      const sub = join(root, "outside", "sub");
      mkdirSync(sub, { recursive: true });
      writeFileSync(join(sub, "rx.xml"), LINKED_PAYLOAD);
      symlinkSync(sub, join(root, "test/fixtures/linked"));
      seedRegularSrc(root);
      git("add", "-A");
      git("commit", "-qm", "base");

      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toContain("test/fixtures/linked");
      expect(r.stderr).toMatch(/a symbolic link/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Skipped under Deno: its `node:fs` reports a FIFO as no kind at all (`isFIFO()` is false), so
  // the scanner can say only "not a regular file". The refusal itself still holds there.
  it.skipIf(ON_DENO)(
    "all mode REFUSES a non-link non-regular entry too (a FIFO), by its own kind",
    () => {
      // The closed kind set is not symlink-only: a FIFO under a scan root would block
      // `readFileSync` forever, which is a scan that never finishes rather than one
      // that reports clean. Both are refusals here.
      const { root, git } = makeScratchRepo();
      try {
        seedRegularSrc(root);
        git("add", "-A");
        git("commit", "-qm", "base");
        const fifo = spawnSync("mkfifo", [join(root, "scripts", "zz-fifo")], { shell: false });
        expect(fifo.status, "mkfifo unavailable").toBe(0);

        const r = runScannerIn(root, []);
        expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
        expect(r.stderr).toContain("scripts/zz-fifo");
        expect(r.stderr).toMatch(/a FIFO/);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("names EVERY offender, not just the first", () => {
    // A gate that has to be re-run once per link is a gate developers learn to
    // distrust, and the count in the message is what makes the list checkable.
    const { root, git } = makeScratchRepo();
    try {
      const target = writeLinkedPayload(root);
      seedRegularSrc(root);
      symlinkSync(target, join(root, "test/fixtures/script/a.xml"));
      symlinkSync(target, join(root, "src/b.ts"));
      git("add", "-A");
      git("commit", "-qm", "base");

      const r = runScannerIn(root, []);
      expect(r.code, `stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toContain("test/fixtures/script/a.xml");
      expect(r.stderr).toContain("src/b.ts");
      expect(r.stderr).toMatch(/2 entries are not regular files/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("EXEMPTS a gitignored non-regular entry: one boundary, not a stricter one for links", () => {
    // The walk already drops a gitignored FILE. Applying a second, stricter rule to
    // links alone would mean a link could not be excluded by the mechanism its
    // regular-file neighbour is excluded by. This is the test that keeps the two in
    // step -- and it is also the negative control on the refusal: it proves the
    // refusal is conditional rather than fired by the mere presence of a link.
    const { root, git } = makeScratchRepo();
    try {
      const target = writeLinkedPayload(root);
      symlinkSync(target, join(root, "test/fixtures/script/ignored.xml"));
      writeFileSync(join(root, ".gitignore"), "test/fixtures/script/ignored.xml\n");
      seedRegularSrc(root);
      git("add", "-A");
      git("commit", "-qm", "base");

      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(0);
      expect(r.stdout).toMatch(/OK: no hits/);
      expect(scannedCount(r)).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does NOT exempt a symlink that is gitignored but FORCE-ADDED (tracked wins)", () => {
    // The exemption above is load-bearing and its safety rests on a git default:
    // `git check-ignore` is INDEX-AWARE, so a path that is tracked is not reported as
    // ignored even when a pattern matches it. Measured here rather than assumed,
    // because `--no-index` on that call (or a git default change) would reopen the
    // hole on the walk with nothing else going red.
    const { root, git } = makeScratchRepo();
    try {
      const target = writeLinkedPayload(root);
      const link = "test/fixtures/script/forced.xml";
      symlinkSync(target, join(root, link));
      writeFileSync(join(root, ".gitignore"), "test/fixtures/script/forced.xml\n");
      seedRegularSrc(root);
      git("add", "-A");
      git("add", "-f", link);
      git("commit", "-qm", "base");
      // Premise: the pattern matches, and the path is tracked anyway.
      expect(git("ls-files", "-s", link)).toMatch(/^120000 /);

      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toContain(link);
      expect(r.stderr).toMatch(/a symbolic link/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("NEGATIVE CONTROL: a corpus of ordinary regular files still passes", () => {
    // A gate that only ever refuses is not a gate. The same tree without the link
    // reports OK over a non-zero denominator.
    const { root, git } = makeScratchRepo();
    try {
      writeFileSync(join(root, "test/fixtures/script/ok.xml"), VIOLATOR.replace(/Anderson/, "Doe"));
      seedRegularSrc(root);
      git("add", "-A");
      git("commit", "-qm", "base");

      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(0);
      expect(scannedCount(r)).toBeGreaterThanOrEqual(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("SEEDED IN THIS CHECKOUT: an in-repo symlink reds the real all-mode sweep", () => {
    // The repo's own rule: a violator in an OS temp dir is never enumerated by an
    // all-mode scan of THIS corpus, so proving it there proves nothing about the
    // sweep CI runs. Seeded under a real scan root, in a directory no other module
    // `readdirSync`s, and removed in a `finally` like every other in-repo seed here.
    const seed = join(REPO_ROOT, "test/scripts/zz-phi-scan-seed-link.xml");
    const target = join(dir, `zz-${PAYLOAD_TOKEN.toLowerCase()}-marguerite.xml`);
    try {
      writeFileSync(target, LINKED_PAYLOAD);
      symlinkSync(target, seed);
      const r = runScanner([]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toContain("test/scripts/zz-phi-scan-seed-link.xml");
      expect(r.stderr).toMatch(/a symbolic link/);
      expect(`${r.stdout}${r.stderr}`.toLowerCase()).not.toContain(PAYLOAD_TOKEN.toLowerCase());
    } finally {
      rmSync(seed, { force: true });
    }
  });
});

describe("phi-scan --staged: a non-regular staged entry refuses the scan", () => {
  it("REFUSES a newly staged symlink (status A), and never echoes its target", () => {
    const { root, git } = makeScratchRepo();
    try {
      const target = writeLinkedPayload(root);
      const link = "test/fixtures/script/leak.xml";
      seedRegularSrc(root);
      git("add", "-A");
      git("commit", "-qm", "base");
      symlinkSync(target, join(root, link));
      git("add", "-A");
      // Premise: git really staged a mode-120000 blob. Without this the case could
      // pass on a tree where no link was staged at all.
      expect(git("ls-files", "-s", link)).toMatch(/^120000 /);

      const r = runScannerIn(root, ["--staged"]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toContain(link);
      expect(r.stderr).toMatch(/a symbolic link/);
      expect(`${r.stdout}${r.stderr}`.toLowerCase()).not.toContain(PAYLOAD_TOKEN.toLowerCase());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES a TYPECHANGE that replaces a TRACKED file with a symlink (status T)", () => {
    // THE PORT TRAP. In the sibling scanner this was ported from, `--diff-filter=AM`
    // deleted this record before any mode could be read, so the hook passed a
    // mode-120000 blob green while the changelog claimed it refused one. MEASURED
    // HERE on git 2.39.5: this repo's `--diff-filter=d` (an EXCLUSION list) DOES
    // emit `:100644 120000 <sha> <sha> T`, where `--diff-filter=AM` emits nothing at
    // all -- so the mode check is genuinely reachable for an already-tracked path.
    // If this ever reds because someone "made the filter explicit", that is the
    // defect, not the test.
    const { root, git } = makeScratchRepo();
    try {
      const target = writeLinkedPayload(root);
      const rel = "test/fixtures/script/real.xml";
      writeFileSync(join(root, rel), `<Message>\n${PADDING}\n</Message>`);
      seedRegularSrc(root);
      git("add", "-A");
      git("commit", "-qm", "base");
      rmSync(join(root, rel), { force: true });
      symlinkSync(target, join(root, rel));
      git("add", "-A");
      // Premise, asserted before the behaviour: git scored this as a typechange.
      expect(git("diff", "--cached", "--name-status")).toMatch(/^T/m);

      const r = runScannerIn(root, ["--staged"]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toContain(rel);
      expect(r.stderr).toMatch(/a symbolic link/);
      expect(`${r.stdout}${r.stderr}`.toLowerCase()).not.toContain(PAYLOAD_TOKEN.toLowerCase());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES a staged GITLINK where this route's path scope reaches it", () => {
    // A stray nested repository stages as mode 160000, whose `git show :<path>`
    // carries no blob at all. Scoped honestly: this refuses because
    // `test/fixtures/nested` satisfies `isScannable`. The mode check applies WITHIN
    // the route's existing scope and does not widen it.
    const { root, git } = makeScratchRepo();
    try {
      seedRegularSrc(root);
      git("add", "-A");
      git("commit", "-qm", "base");
      const inner = join(root, "test", "fixtures", "nested");
      mkdirSync(inner, { recursive: true });
      const innerGit = (...a: string[]): void => {
        spawnSync("git", a, { cwd: inner, encoding: "utf8", shell: false });
      };
      innerGit("init", "-q");
      innerGit("config", "user.email", "test@example.com");
      innerGit("config", "user.name", "test");
      writeFileSync(join(inner, "a.txt"), "hi\n");
      innerGit("add", "-A");
      innerGit("commit", "-qm", "inner");
      git("add", "test/fixtures/nested");
      expect(git("ls-files", "-s", "test/fixtures/nested")).toMatch(/^160000 /);

      const r = runScannerIn(root, ["--staged"]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toContain("test/fixtures/nested");
      expect(r.stderr).toMatch(/a gitlink/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES rather than scans a possibly-short list when a --raw record does not parse", () => {
    // Reading `--raw` instead of `--name-only` means parsing a record shape. A shape
    // this scanner does not recognize could silently shorten the list, which is the
    // one thing a safety enumerator must never do, so it refuses instead. Driven by
    // a `git` shim that corrupts ONLY `git diff`; `git show` still reaches real git.
    const { root, git } = makeScratchRepo();
    try {
      writeFileSync(
        join(root, "test/fixtures/script/newrx.xml"),
        `<Message>\n${PADDING}\n</Message>`,
      );
      git("add", "-A");
      git("commit", "-qm", "base");

      const shimRoot = join(root, "shim");
      mkdirSync(shimRoot, { recursive: true });
      writeFileSync(
        join(shimRoot, "git"),
        `#!/bin/sh\n` +
          `if [ "$1" = "diff" ]; then printf 'not-a-raw-record\\0test/fixtures/script/newrx.xml\\0'; exit 0; fi\n` +
          `exec '${realGit()}' "$@"\n`,
        { mode: 0o755 },
      );

      const r = runScannerShimmedWith(root, shimRoot, ["--staged"]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toMatch(/unrecognized record/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES a `.md`-named symlink, so the two routes agree on the same entry", () => {
    // The refusal boundary is `isUnderScanRoot`, NOT `isScannable`: the `.md`
    // exemption is a judgement about a file whose BYTES the scan could have read, and
    // a link's NAME is no evidence about the other side. MEASURED on an earlier draft of
    // this check, when both used `isScannable`: all mode refused (exit 2) over
    // `test/fixtures/script/notes.md` while `--staged` printed
    // `OK: no hits (1 file(s) scanned)` and exited 0 over the SAME entry. A staged
    // link is still a blob whose content is the target path, and a target path can
    // itself carry PHI, so the disagreement was the pre-commit route's to lose.
    const { root, git } = makeScratchRepo();
    try {
      const target = writeLinkedPayload(root);
      const link = "test/fixtures/script/notes.md";
      seedRegularSrc(root);
      git("add", "-A");
      git("commit", "-qm", "base");
      symlinkSync(target, join(root, link));
      git("add", "-A");
      expect(git("ls-files", "-s", link)).toMatch(/^120000 /);

      const staged = runScannerIn(root, ["--staged"]);
      expect(staged.code, `stdout: ${staged.stdout} stderr: ${staged.stderr}`).toBe(2);
      expect(staged.stderr).toContain(link);
      expect(staged.stderr).toMatch(/a symbolic link/);

      // ...and the walk says the same thing about the same entry.
      const all = runScannerIn(root, []);
      expect(all.code, `stdout: ${all.stdout} stderr: ${all.stderr}`).toBe(2);
      expect(all.stderr).toContain(link);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still SCANS a staged regular `.md`-adjacent corpus: the `.md` READ exemption is intact", () => {
    // The refusal boundary widened; the READ boundary did not. A staged regular
    // markdown file is still not read (documentation legitimately quotes violator
    // values -- this scanner's own override log does), so it contributes nothing to
    // the denominator and cannot red the gate.
    const { root, git } = makeScratchRepo();
    try {
      seedRegularSrc(root);
      git("add", "-A");
      git("commit", "-qm", "base");
      writeFileSync(join(root, "test/fixtures/script/notes.md"), LINKED_PAYLOAD);
      git("add", "-A");

      const r = runScannerIn(root, ["--staged"]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(0);
      expect(scannedCount(r)).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("NEGATIVE CONTROL: a staged REGULAR file is still scanned, and still caught", () => {
    // The mode check must not have turned `--staged` into a route that only ever
    // refuses. A staged regular file carrying PHI still reds with a hit, not a
    // refusal, and `catches PHI in a staged TYPECHANGE (symlink replaced by a real
    // file)` above covers the reverse direction: a link replaced by a real file is
    // scanned as the file it became.
    const { root, git } = makeScratchRepo();
    try {
      const rel = "test/fixtures/script/newrx.xml";
      writeFileSync(join(root, rel), `<Message>\n${PADDING}\n</Message>`);
      git("add", "-A");
      git("commit", "-qm", "base");
      writeFileSync(join(root, rel), LINKED_PAYLOAD);
      git("add", "-A");

      const r = runScannerIn(root, ["--staged"]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(1);
      expect(r.stderr).toContain(hitLine("<LastName>", NAME_RULE));
      expect(scannedCount(r)).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("phi-scan: this suite is exercising THIS package's scanner", () => {
  it("negative control on identity: the scanner under test belongs to @cosyte/ncpdp", () => {
    // Parallel work on sibling repos shares a scratch area, and a scanner ported
    // between siblings looks almost identical. This pins that the subject of every
    // case above is this package's file and not a sibling's copy that happened to be
    // reachable, so a green run cannot be green about the wrong repo.
    const pkg: unknown = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    const name: unknown =
      typeof pkg === "object" && pkg !== null && "name" in pkg ? pkg.name : undefined;
    expect(name).toBe("@cosyte/ncpdp");
    expect(name).not.toBe("@cosyte/terminology");
    expect(SCANNER_PATH.startsWith(REPO_ROOT)).toBe(true);
    expect(existsSync(SCANNER_PATH)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The bytes git carries: the index route, a UNION with the walk
//
// EVERY RULE ABOVE RECONCILES PATH SETS, AND A PATH SET CANNOT SEE WHAT IS AT THE
// PATH. `observation, not existence` proves each tracked in-scope path was OPENED.
// The walk then reads the WORKING TREE, and the working tree is not the committed
// corpus, so a payload sitting in the index at an opened path was invisible to every
// rule in this file.
//
// MEASURED ON `2cade73` in a local clone with the root rule, the reconciliation and
// the observed-nothing floor all in place and passing: a synthetic name-and-DOB
// SCRIPT payload put into the index at a tracked in-scope path, working-tree copy
// left clean, printed `OK: no hits (125 file(s) scanned)` and exited **0**. The
// healthy control on the same clone printed the same 125. THE DENOMINATOR IS RIGHT
// AND THAT IS THE POINT, for the third time in this file: every tracked path WAS
// opened. The sweep opened the wrong copy.
//
// THE UNMERGED CASE IS THE SHARP ONE AND IT LIVES INSIDE THE SAME GAP. `--staged`
// already refuses an unmerged path, from `--raw`'s status `U` and destination mode
// `000000` -- that half is closed in this repo and the last case below pins that it
// STAYS closed, because this route must not be credited with it. `git ls-files -s`
// describes the identical index completely differently: the path appears THREE times,
// at stages 1, 2 and 3, each with an ORDINARY blob mode. A route that took the first
// record would scan stage 1, THE MERGE BASE, and label it "as git carries it" -- the
// one content neither side is proposing. So EVERY stage present is read, each labelled
// with its own stage, and all three are pinned below, one at a time. A draft that
// instead kept only stage 0 wherever a stage-0 entry existed is pinned as an escape by
// `READS EVERY STAGE` below: git will hold stage 0 AND stages 1/2/3 for one path.
//
// THE FIXTURES FABRICATE THE INDEX WITH `git update-index --index-info` RATHER THAN
// RUNNING `git merge`, and that is not a shortcut. A merge needs a committer
// identity; a runner without one dies at exit 128 on "Committer identity unknown"
// BEFORE TOUCHING THE INDEX, and a premise assertion that accepts any non-zero exit
// accepts that crash and grades nothing. `--index-info` is deterministic, needs no
// identity, and produces an entry-identical unmerged index -- and the premise here is
// asserted against the RUN'S OWN ARTIFACT (`git ls-files -s` output, stage by stage)
// rather than against an exit code.
// ---------------------------------------------------------------------------

/** Run the scanner in `cwd` with extra environment (for `GIT_*` redirection). */
function runScannerEnv(cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv): RunResult {
  const r = spawnSync(TSX_BIN, [SCANNER_PATH, ...args], {
    cwd,
    encoding: "utf8",
    shell: false,
    env: { ...process.env, ...extraEnv },
  });
  return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** `git` in `cwd`, with optional stdin and environment. Array args, never a shell. */
function gitIn(cwd: string, args: string[], input?: string, env?: NodeJS.ProcessEnv): string {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    input,
    env: env === undefined ? process.env : { ...process.env, ...env },
  });
  return r.stdout ?? "";
}

/** How many additional index blobs the report says the sweep read, or -1 if absent. */
function carriedCount(r: RunResult): number {
  const m = /(\d+) additional blob\(s\) read from the git index/.exec(`${r.stdout}${r.stderr}`);
  const raw = m?.[1];
  return raw === undefined ? -1 : Number(raw);
}

describe("phi-scan: the bytes git carries (the index route)", () => {
  // -------------------------------------------------------------------------
  // THE POSITIVE CONTROL, over the corpus this gate actually claims to clear.
  //
  // A suite that has never been seen red is indistinguishable from one that cannot
  // go red, and every other case in this block runs against a four-file scratch
  // repo. This one runs the real sweep over this checkout's real tracked corpus and
  // proves the route fires on it.
  //
  // IT MUTATES NOTHING. `GIT_INDEX_FILE` points git at a COPY of this repo's index
  // and `GIT_OBJECT_DIRECTORY` / `GIT_ALTERNATE_OBJECT_DIRECTORIES` put the marker
  // blob in a temp object store, so the real index, the real object database and the
  // working tree are all untouched and a parallel worker on the same checkout cannot
  // observe anything. That matters more here than convenience: this suite's own
  // header records that mutating THIS repo's index from a test is not an acceptable
  // way to get one, and it is not an acceptable way to get a positive control either.
  // -------------------------------------------------------------------------
  describe("POSITIVE CONTROL over this repo's own corpus", () => {
    /** A doctored copy of this repo's index, plus the env that selects it. */
    function doctoredIndex(): {
      home: string;
      env: NodeJS.ProcessEnv;
      victim: string;
      cleanup: () => void;
    } {
      const home = mkdtempSync(join(tmpdir(), "ncpdp-phi-scan-carried-"));
      const objects = join(home, "objects");
      mkdirSync(objects, { recursive: true });
      const gitDir = gitIn(REPO_ROOT, ["rev-parse", "--absolute-git-dir"]).trim();
      const indexCopy = join(home, "index");
      copyFileSync(join(gitDir, "index"), indexCopy);
      const env: NodeJS.ProcessEnv = {
        GIT_INDEX_FILE: indexCopy,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
      };
      // DERIVED from the index, never a hard-coded fixture name: a rename in the
      // corpus must not quietly turn this control into a test of nothing.
      const victim = gitIn(REPO_ROOT, ["ls-files", "--", "src", "test", "scripts"])
        .split("\n")
        .filter((p) => p.length > 0 && !p.toLowerCase().endsWith(".md"))
        .sort()[0];
      expect(victim, "the corpus must contain at least one in-scope tracked file").toBeDefined();
      return {
        home,
        env,
        victim: victim ?? "",
        cleanup: () => rmSync(home, { recursive: true, force: true }),
      };
    }

    it("NEGATIVE CONTROL: the undoctored corpus passes, and the marker is what changes it", () => {
      // The other half of the control, and the one that makes the case below mean
      // something.
      //
      // IT ASSERTS A DIFFERENCE, NOT A ZERO, AND THAT IS DELIBERATE. The obvious form
      // is "an undoctored run reads 0 index blobs", and it is wrong here for a reason
      // worth keeping: this checkout is only byte-clean between commits. A developer
      // mid-slice has edited working copies whose index blobs legitimately differ, so
      // the route legitimately reads them, and a hard `0` would red the suite on every
      // run that had unstaged work -- including the run that develops this file. The
      // deterministic zero is asserted where it IS deterministic: in the scratch-repo
      // CONTROL below, against a `git` that fails on `cat-file`.
      //
      // AND THE ARITHMETIC FORM IS WRONG TOO, AS A REVIEW OF AN EARLIER DRAFT MEASURED.
      // A draft asserted `carried(after) === carried(before) + 1` under the claim
      // "immune to whatever else is unstaged". It is not immune to the ONE file it has
      // to be: if `victim`'s OWN working copy is dirty, the undoctored run already
      // reads `victim`'s index blob, and doctoring only REPLACES that blob, so the
      // count goes 1 -> 1 and a correct scanner reds. Because `victim` is derived as
      // the first sorted in-scope path, the file that breaks it is fixed and knowable.
      // The difference that actually carries the meaning is the one asserted below:
      // the undoctored corpus PASSES, and the same index plus the marker HITS at
      // `victim`'s index locus. That is immune to unstaged work at any path.
      const { home, env, victim, cleanup } = doctoredIndex();
      try {
        const before = runScannerEnv(REPO_ROOT, [], env);
        expect(before.code, `stderr: ${before.stderr}`).toBe(0);
        expect(before.stdout).toMatch(/OK: no hits/);
        expect(carriedCount(before)).toBeGreaterThanOrEqual(0);

        const payload = scriptMsg(
          `<Patient><HumanPatient><Name><LastName>Kowalczyk</LastName></Name></HumanPatient></Patient>`,
        );
        const oid = gitIn(REPO_ROOT, ["hash-object", "-w", "--stdin"], payload, {
          GIT_OBJECT_DIRECTORY: join(home, "objects"),
        }).trim();
        gitIn(
          REPO_ROOT,
          ["update-index", "--cacheinfo", `100644,${oid},${victim}`],
          undefined,
          env,
        );

        const after = runScannerEnv(REPO_ROOT, [], env);
        // The marker's blob WAS read, and it is named at the victim's index locus. Not
        // a count of one more blob: see the note above for the state that breaks that.
        expect(carriedCount(after)).toBeGreaterThanOrEqual(1);
        expect(after.code, `stdout: ${after.stdout} stderr: ${after.stderr}`).toBe(1);
        expect(after.stderr).toContain(`${victim} (git index)`);
      } finally {
        cleanup();
      }
    });

    it("FIRES on a payload the index carries at a tracked path whose working copy is clean", () => {
      const { home, env, victim, cleanup } = doctoredIndex();
      try {
        const payload = scriptMsg(
          `<Patient><HumanPatient><Name><LastName>Kowalczyk</LastName></Name>` +
            `<DateOfBirth><Date>19710204</Date></DateOfBirth></HumanPatient></Patient>`,
        );
        const oid = gitIn(REPO_ROOT, ["hash-object", "-w", "--stdin"], payload, {
          GIT_OBJECT_DIRECTORY: join(home, "objects"),
        }).trim();
        expect(oid).toMatch(/^[0-9a-f]{40,64}$/);
        gitIn(
          REPO_ROOT,
          ["update-index", "--cacheinfo", `100644,${oid},${victim}`],
          undefined,
          env,
        );

        // PREMISE, asserted against git's own artifact rather than an exit code: the
        // doctored index really does carry the payload at that path, and the working
        // tree copy really is the clean committed one.
        expect(gitIn(REPO_ROOT, ["ls-files", "-s", "--", victim], undefined, env).trim()).toBe(
          `100644 ${oid} 0\t${victim}`,
        );
        expect(readFileSync(join(REPO_ROOT, victim), "utf8")).not.toContain("Kowalczyk");

        const r = runScannerEnv(REPO_ROOT, [], env);
        expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(1);
        expect(r.stderr).toContain(`${victim} (git index)`);
        expect(r.stderr).toContain(hitLine("<LastName>", NAME_RULE));
        // The file denominator is UNCHANGED and still right: every tracked path was
        // opened. That is exactly why no count could ever have caught this.
        expect(scannedCount(r)).toBeGreaterThan(0);
        expect(carriedCount(r)).toBeGreaterThanOrEqual(1);

        // And nothing in this checkout moved.
        expect(gitIn(REPO_ROOT, ["status", "--porcelain", "--", victim]).trim()).toBe("");
      } finally {
        cleanup();
      }
    });
  });

  // -------------------------------------------------------------------------
  // The mechanism, in a throwaway repo.
  // -------------------------------------------------------------------------
  /** A scratch repo with a committed, clean, in-scope corpus. */
  function scratchCarried(): { root: string; git: (...a: string[]) => string; rel: string } {
    const { root, git } = makeScratchRepo();
    const rel = "test/fixtures/script/newrx.xml";
    writeFileSync(join(root, "src", "index.ts"), "export const v = 1;\n");
    writeFileSync(join(root, rel), "<Message><A>clean</A></Message>\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    return { root, git, rel };
  }

  /** The marker payload: one surname outside the allow-list, in a `<LastName>`. */
  const CARRIED_MARKER = `<Message><Patient><Name><LastName>Kowalczyk</LastName></Name></Patient></Message>\n`;

  it("CONTROL: a clean checkout reads ZERO index blobs, so `cat-file` is never invoked", () => {
    // Proved with a `git` that FAILS on `cat-file`: if the route called it here, this
    // would refuse. A clean checkout matches every index entry at its OWN path, so the
    // (path, content) key covers all of them, and this is the assertion that the common
    // case is genuinely free rather than merely fast.
    const { root } = scratchCarried();
    const shimRoot = join(root, "..", `shim-${String(process.pid)}-clean`);
    try {
      const shim = gitShim('case "$1" in cat-file) exit 3;; esac', shimRoot);
      const r = runScannerShimmed(root, shim);
      expect(r.code, `stderr: ${r.stderr}`).toBe(0);
      expect(carriedCount(r)).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(shimRoot, { recursive: true, force: true });
    }
  });

  it("CATCHES a payload in the index whose working-tree copy is clean", () => {
    const { root, git, rel } = scratchCarried();
    try {
      writeFileSync(join(root, rel), CARRIED_MARKER);
      git("add", rel);
      // Put the clean bytes back on disk WITHOUT staging them: index dirty, walk clean.
      writeFileSync(join(root, rel), "<Message><A>clean</A></Message>\n");

      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(1);
      expect(r.stderr).toContain(`${rel} (git index)`);
      expect(r.stderr).toContain(hitLine("<LastName>", NAME_RULE));
      expect(carriedCount(r)).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ONE FETCH PER OBJECT: a file at two paths is one blob, read once, reported twice", () => {
    const { root, git, rel } = scratchCarried();
    try {
      const second = "test/fixtures/script/copy.xml";
      writeFileSync(join(root, rel), CARRIED_MARKER);
      writeFileSync(join(root, second), CARRIED_MARKER);
      git("add", rel, second);
      writeFileSync(join(root, rel), "<Message><A>clean</A></Message>\n");
      writeFileSync(join(root, second), "<Message><A>clean</A></Message>\n");

      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout}`).toBe(1);
      // TWO entries carry the payload and BOTH are reported, from ONE fetched blob.
      expect(r.stderr).toContain(`${rel} (git index)`);
      expect(r.stderr).toContain(`${second} (git index)`);
      expect(carriedCount(r)).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("THE EOL AXIS: when the two copies differ only by line ending, BOTH are scanned", () => {
    // THE REASON THE DEDUP KEY CARRIES THE CONTENT AND NOT THE PATH ALONE. This repo has no
    // `.gitattributes` and no `core.autocrlf` today, and all of its tracked in-scope
    // blobs measure byte-identical to their working copies -- so the axis is derived
    // here rather than ported, in the state that makes it live: under a `text
    // eol=crlf` attribute git stores LF and materialises CRLF, so EVERY text file
    // diverges at once. A path-keyed dedup would silently drop one of the two copies
    // with the denominator unchanged.
    const { root, git, rel } = scratchCarried();
    try {
      writeFileSync(join(root, ".gitattributes"), "*.xml text eol=crlf\n");
      writeFileSync(join(root, rel), CARRIED_MARKER);
      git("add", "-A");
      git("commit", "-qm", "crlf");
      // Re-materialise through the smudge filter so the working copy really is CRLF.
      rmSync(join(root, rel), { force: true });
      git("checkout", "--", rel);

      const onDisk = readFileSync(join(root, rel));
      const inIndex = spawnSync("git", ["cat-file", "blob", `:${rel}`], { cwd: root, shell: false })
        .stdout as Buffer;
      // PREMISE, from the run's own artifact: the two copies really do differ, and
      // they differ only by the line ending.
      expect(onDisk.equals(inIndex)).toBe(false);
      expect(onDisk.toString("utf8").replace(/\r\n/g, "\n")).toBe(inIndex.toString("utf8"));

      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout}`).toBe(1);
      // The walk found it on disk AND the index copy was read as well, rather than
      // deduped away because the path had already been seen.
      expect(r.stderr).toContain(`[phi-scan] HIT: ${rel}\n`);
      expect(r.stderr).toContain(`${rel} (git index)`);
      expect(carriedCount(r)).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("phi-scan: the index route and UNMERGED paths (every stage is read)", () => {
  /** A scratch repo with one committed in-scope fixture, plus its `git` helper. */
  function scratchUnmerged(): { root: string; git: (...a: string[]) => string; rel: string } {
    const { root, git } = makeScratchRepo();
    const rel = "test/fixtures/script/conflict.xml";
    writeFileSync(join(root, "src", "index.ts"), "export const v = 1;\n");
    writeFileSync(join(root, rel), "<Message><A>ours</A></Message>\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    return { root, git, rel };
  }

  /**
   * Fabricate an unmerged index entry for `rel` with the marker at `stage`.
   *
   * `git update-index --index-info` rather than `git merge`: it is deterministic, it
   * needs NO committer identity (a runner without one dies at exit 128 before the
   * index is touched, and a "not zero" premise assertion accepts that crash), and the
   * entry it produces is what a real conflict produces -- ordinary blob modes at
   * stages 1, 2 and 3, and no stage 0.
   */
  function plantUnmerged(root: string, rel: string, stage: 1 | 2 | 3, marker: string): void {
    const ours = spawnSync("git", ["rev-parse", `:${rel}`], {
      cwd: root,
      encoding: "utf8",
    }).stdout.trim();
    const mark = gitIn(root, ["hash-object", "-w", "--stdin"], marker).trim();
    const oidFor = (s: 1 | 2 | 3): string => (s === stage ? mark : ours);
    gitIn(root, ["update-index", "--index-info"], `0 ${"0".repeat(ours.length)}\t${rel}\n`);
    gitIn(
      root,
      ["update-index", "--index-info"],
      [1, 2, 3].map((s) => `100644 ${oidFor(s as 1 | 2 | 3)} ${String(s)}\t${rel}`).join("\n") +
        "\n",
    );
  }

  const MARKER = `<Message><Patient><Name><LastName>Kowalczyk</LastName></Name></Patient></Message>\n`;

  for (const stage of [1, 2, 3] as const) {
    it(`CATCHES a payload living only at STAGE ${String(stage)}`, () => {
      // One case per stage, because "we read the unmerged path" and "we read the
      // stage the payload is in" are different claims. Stage 1 is the MERGE BASE --
      // the content NEITHER side is proposing, and the one a first-record reader
      // would have scanned while labelling it "as git carries it".
      const { root, rel } = scratchUnmerged();
      try {
        plantUnmerged(root, rel, stage, MARKER);

        // PREMISE, from the run's own artifact and not from an exit code: the index
        // really is unmerged, at three ORDINARY blob modes, with no stage 0.
        const staged = gitIn(root, ["ls-files", "-s", "--", rel]).trim().split("\n");
        expect(staged).toHaveLength(3);
        expect(staged.map((l) => l.slice(0, 6))).toEqual(["100644", "100644", "100644"]);
        expect(staged.map((l) => l.split("\t")[0]?.slice(-1))).toEqual(["1", "2", "3"]);
        // And the working tree carries the clean committed copy, so the walk is blind.
        expect(readFileSync(join(root, rel), "utf8")).not.toContain("Kowalczyk");

        const r = runScannerIn(root, []);
        expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(1);
        expect(r.stderr).toContain(`${rel} (git index, stage ${String(stage)})`);
        expect(r.stderr).toContain(hitLine("<LastName>", NAME_RULE));
        // The other two stages are byte-identical to the walked copy, so content
        // dedup drops them: exactly ONE blob is fetched.
        expect(carriedCount(r)).toBe(1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  it("NEGATIVE CONTROL: an unmerged path carrying nothing new passes, and reads nothing", () => {
    // Without this, every case above would also pass on a route that refused every
    // unmerged path outright, which would be a different (and much blunter) rule.
    const { root, rel } = scratchUnmerged();
    try {
      plantUnmerged(root, rel, 3, "<Message><A>ours</A></Message>\n");
      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(0);
      expect(carriedCount(r)).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does NOT re-close the `--staged` half, which refuses an unmerged path already", () => {
    // The two routes describe the same index differently ON PURPOSE, and this route
    // must not be credited with a state that was closed here before it existed:
    // `git diff --cached --raw` reports status `U` with destination mode `000000`,
    // so `--staged` refuses (exit 2) over the identical fabricated index that all
    // mode reads through, stage by stage.
    const { root, rel } = scratchUnmerged();
    try {
      plantUnmerged(root, rel, 3, MARKER);
      const r = runScannerIn(root, ["--staged"]);
      expect(r.code, `stdout: ${r.stdout}`).toBe(2);
      expect(r.stderr).toMatch(/no stage-0 blob/);
      expect(r.stderr).toContain(rel);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("FAILS CLOSED (exit 2) when `git cat-file` cannot answer for a blob it must read", () => {
    const { root, git, rel } = scratchUnmerged();
    const shimRoot = join(root, "..", `shim-${String(process.pid)}-catfile`);
    try {
      writeFileSync(join(root, rel), MARKER);
      git("add", rel);
      writeFileSync(join(root, rel), "<Message><A>ours</A></Message>\n");
      const shim = gitShim('case "$1" in cat-file) exit 3;; esac', shimRoot);
      const r = runScannerShimmed(root, shim);
      expect(r.code, `stdout: ${r.stdout}`).toBe(2);
      expect(r.stdout).not.toMatch(/OK/);
      expect(r.stderr).toMatch(/could not read 1 blob\(s\) from the git object database/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(shimRoot, { recursive: true, force: true });
    }
  });

  it("applies `--allow-fixture` to BOTH copies: no index hit is reported at a withdrawn path", () => {
    // An override is a statement about a PATH. Withdrawing the working-tree copy
    // while still scanning the index copy would make one flag mean two things at one
    // path. THIS CASE USED TO ASSERT EXIT 0, over an UNTRACKED seed that had no index
    // copy at all, so it never tested the claim in its own title. It now runs against
    // a tracked path whose INDEX copy carries the violator, and asserts the claim
    // that still holds under the completeness rule: the run refuses, and the refusal
    // is not accompanied by a hit from the index copy of the withdrawn path.
    const { root, git, rel } = scratchUnmerged();
    try {
      writeFileSync(join(root, rel), MARKER);
      git("add", rel);
      writeFileSync(join(root, rel), "<Message><A>clean</A></Message>\n");
      writeFileSync(
        join(root, "phi-scan-overrides.md"),
        `# phi-scan bypass log\n\n## Entries\n\n### ${rel}\n\n`,
      );

      // PREMISE: without the override this index copy IS read and DOES red, so a
      // silent run below is the override applying rather than nothing being there.
      const control = runScannerIn(root, []);
      expect(control.code, `stdout: ${control.stdout} stderr: ${control.stderr}`).toBe(1);
      expect(control.stderr).toContain(`${rel} (git index)`);

      const r = runScannerIn(root, ["--allow-fixture", rel]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stdout).not.toMatch(/OK: no hits/);
      expect(r.stderr).not.toContain(`${rel} (git index)`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("phi-scan: the index route's dedup key, and every stage", () => {
  /**
   * A fragment payload: leading prose, so `isXmlDocument` declines it and no
   * separator is present, which means `detectFormats` reaches its EXTENSION fallback.
   * That is what makes the scan PATH-SENSITIVE, and therefore what makes an
   * object-name-only dedup key wrong.
   */
  const FRAGMENT =
    "release notes for the ePrescribing fixture set\n<LastName>Zzqxlarn</LastName>\n";

  function scratchFragment(): { root: string; git: (...a: string[]) => string; rel: string } {
    const { root, git } = makeScratchRepo();
    const rel = "test/fixtures/script/newrx.xml";
    writeFileSync(join(root, "src", "index.ts"), "export const v = 1;\n");
    writeFileSync(join(root, rel), "<Message><A>clean</A></Message>\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    return { root, git, rel };
  }

  it("PREMISE: the same bytes get DIFFERENT scans at two paths, which is why the key is a pair", () => {
    // Asserted from the scanner's own output rather than by reading `detectFormats`:
    // at `.xml` the fragment earns the SCRIPT scanner and reds; at `.orig` the same
    // bytes earn only the shape pass and go green. If this ever stops being true the
    // case below stops testing anything, and it will say so here first.
    const { root, rel } = scratchFragment();
    try {
      const asXml = join(root, rel);
      const asOrig = `${asXml}.orig`;
      writeFileSync(asXml, FRAGMENT);
      writeFileSync(asOrig, FRAGMENT);
      expect(runScanner([asXml]).code).toBe(1);
      expect(runScanner([asOrig]).code, "the fragment must be inert at a .orig path").toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a decoy at ANOTHER path cannot cancel the index copy (the key is path + content)", () => {
    // THE ESCAPE THIS PINS. An object-name-only dedup let bytes the walk read at an
    // untracked, non-gitignored `newrx.xml.orig` -- exactly what `git mergetool`
    // leaves, and `*.orig` is not in this repo's `.gitignore` -- cancel the index copy
    // of the identical bytes at the tracked `newrx.xml`, which earns a structural
    // scanner where the decoy earns none. Measured before the fix, in this exact
    // fixture shape: `OK: no hits (4 file(s) scanned, 0 additional blob(s) read from
    // the git index)`, exit 0.
    const { root, git, rel } = scratchFragment();
    try {
      writeFileSync(join(root, rel), FRAGMENT);
      git("add", rel);
      writeFileSync(join(root, rel), "<Message><A>clean</A></Message>\n");
      writeFileSync(join(root, `${rel}.orig`), FRAGMENT);

      // PREMISE, from git itself: the decoy really is untracked and really is not
      // ignored, so the walk really does read it.
      expect(git("ls-files", "--", `${rel}.orig`).trim()).toBe("");
      expect(
        spawnSync("git", ["check-ignore", "-q", `${rel}.orig`], { cwd: root }).status,
        "the decoy must not be gitignored, or the walk never reads it",
      ).not.toBe(0);

      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(1);
      expect(r.stderr).toContain(`${rel} (git index)`);
      expect(r.stderr).toContain(hitLine("<LastName>", NAME_RULE));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("READS EVERY STAGE: a stage-0 entry does NOT mean the path is merged", () => {
    // git will hold stage 0 AND stages 1/2/3 for one path, and calls it `UU`. A draft
    // that kept only stage 0 whenever one existed dropped the other stages SILENTLY:
    // measured in this exact fixture shape, `OK: no hits (3 file(s) scanned, 0
    // additional blob(s) read from the git index)`, exit 0, while `--staged` refused
    // the identical index at exit 2.
    const { root, rel } = scratchFragment();
    try {
      const clean = gitIn(root, ["rev-parse", `:${rel}`]).trim();
      const mark = gitIn(root, ["hash-object", "-w", "--stdin"], FRAGMENT).trim();
      gitIn(root, ["update-index", "--index-info"], `0 ${"0".repeat(clean.length)}\t${rel}\n`);
      gitIn(
        root,
        ["update-index", "--index-info"],
        `100644 ${clean} 0\t${rel}\n100644 ${mark} 3\t${rel}\n`,
      );

      // PREMISE, from the run's own artifact: both stages really are in the index, and
      // git really does regard the path as unmerged.
      expect(gitIn(root, ["ls-files", "-s", "--", rel]).trim().split("\n")).toHaveLength(2);
      expect(gitIn(root, ["status", "--porcelain", "--", rel]).trim()).toBe(`UU ${rel}`);

      const r = runScannerIn(root, []);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(1);
      expect(r.stderr).toContain(`${rel} (git index, stage 3)`);
      expect(r.stderr).toContain(hitLine("<LastName>", NAME_RULE));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// THE COMPLETENESS RULE: a target enumerated and never read REFUSES (exit 2).
//
// The defect these pin was measured by `cosyte/config`'s drift probe against this
// scanner, not derived from a sibling's write-up: it ran
// `phi-scan <violator> <decoy> --allow-fixture <decoy>`, this scanner reported only
// its HITS code, and the same argv over a corpus whose ONLY violator is withdrawn
// therefore reported `OK` at exit 0.
//
// EVERY CASE HERE HAS A NEGATIVE CONTROL BY MUTATION at the end of the block: the
// shipped scanner with the one line that applies the rule removed, run against the
// same fixtures, must reproduce both symptoms. An assertion nobody has seen fail is
// indistinguishable from one that cannot.
// ---------------------------------------------------------------------------

/** The probe's own corpus shape, so these cases test what the drift gate tests. */
function scratchProbeCorpus(): { root: string; violator: string; decoy: string } {
  const { root, git } = makeScratchRepo();
  const violator = "test/fixtures/probe-violator.txt";
  const decoy = "test/fixtures/probe-decoy.txt";
  writeFileSync(join(root, "src", "index.ts"), "export const v = 1;\n");
  // A dashed-SSN shape, assembled from parts so this source file carries no literal.
  writeFileSync(join(root, violator), `patient ssn ${digits("123", "-45-", "6789")} on file\n`);
  writeFileSync(join(root, decoy), "nothing to see here\n");
  writeFileSync(
    join(root, "phi-scan-overrides.md"),
    `# phi-scan bypass log\n\n## Entries\n\n### ${decoy}\n\n### ${violator}\n\n`,
  );
  git("add", "-A");
  git("commit", "-qm", "probe corpus");
  return { root, violator, decoy };
}

/**
 * The single line whose removal removes the completeness rule and nothing else,
 * pinned as a literal so a rename reddens HERE rather than quietly turning the
 * mutant below back into the shipped scanner.
 */
const COMPLETENESS_LINE =
  "    refuseUnread(unreadTargets(enumerated, observedPaths, toleratedPaths));";

/** Write a copy of the shipped scanner with the completeness rule removed. */
function writeMutantScanner(root: string): string {
  const source = readFileSync(SCANNER_PATH, "utf8");
  const occurrences = source.split(COMPLETENESS_LINE).length - 1;
  // The mutation has to be known to have HAPPENED. A silent no-op replace would
  // make the control below assert that the shipped scanner reds, which it does.
  expect(occurrences, "the pinned completeness line is no longer in scripts/phi-scan.ts").toBe(1);
  const rel = "scripts/phi-scan-mutant.ts";
  writeFileSync(join(root, rel), source.replace(COMPLETENESS_LINE, "    refuseUnread([]);"));
  return rel;
}

describe("phi-scan: the completeness rule", () => {
  it("PREMISE: the payload is detected, and the decoy is clean on its own", () => {
    // Without both of these an unread target cannot be told from a clean one, and
    // every case below would pass over a scanner that reads nothing.
    const { root, violator, decoy } = scratchProbeCorpus();
    try {
      expect(runScannerIn(root, [violator]).code).toBe(1);
      expect(runScannerIn(root, [decoy]).code, `the decoy must scan clean`).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES (exit 2) in paths mode over a target withdrawn after enumeration", () => {
    const { root, violator, decoy } = scratchProbeCorpus();
    try {
      const r = runScannerIn(root, [violator, decoy, "--allow-fixture", decoy]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toMatch(/1 target was enumerated and never read/);
      expect(r.stderr).toContain(`- ${decoy}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prints the HITS FIRST, so the refusal cannot swallow one", () => {
    // This is the only refusal in the scanner that reports hits before refusing, and
    // the reason is structural: it fires after the LAST read, so its hit list is
    // final for the corpus that was actually opened. `config`'s probe also depends on
    // it -- a run that printed nothing would be graded `inconclusive`, never a pass.
    const { root, violator, decoy } = scratchProbeCorpus();
    try {
      const r = runScannerIn(root, [violator, decoy, "--allow-fixture", decoy]);
      expect(r.stderr).toContain(hitLine("(ssn)", "dashed SSN pattern"));
      expect(r.stderr).toContain(`HIT: ${violator}`);
      // And the OK line is never printed beside a refusal.
      expect(r.stdout).not.toMatch(/OK: no hits/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES (exit 2) when the withdrawn target is the run's ONLY violator", () => {
    // The consequence the drift probe named: the same argv over a corpus whose only
    // violator is withdrawn used to report clean.
    const { root, violator, decoy } = scratchProbeCorpus();
    try {
      const r = runScannerIn(root, [violator, decoy, "--allow-fixture", violator]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stdout).not.toMatch(/OK: no hits/);
      expect(r.stderr).toContain(`- ${violator}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES (exit 2) in --staged mode over a withdrawn staged path", () => {
    // The route a commit is actually blocked on, and the one a bypass is most
    // tempting on. `--staged` takes no positional path, so the flag is the only way
    // to reach the state at all.
    const { root, decoy } = scratchProbeCorpus();
    try {
      writeFileSync(join(root, decoy), "still nothing to see here\n");
      spawnSync("git", ["add", decoy], { cwd: root, encoding: "utf8", shell: false });
      const r = runScannerIn(root, ["--staged", "--allow-fixture", decoy]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toContain(`- ${decoy}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("REFUSES (exit 2) in all mode over a withdrawn UNTRACKED file", () => {
    // The cell the index reconciliation cannot cover, which is why the completeness
    // rule is not redundant with it: an untracked file is never in `git ls-files`, so
    // only a difference against THIS RUN's enumeration can witness it.
    const { root, violator } = scratchProbeCorpus();
    try {
      const untracked = "test/fixtures/probe-untracked.txt";
      writeFileSync(join(root, untracked), `patient ssn ${digits("123", "-45-", "6789")} here\n`);
      writeFileSync(
        join(root, "phi-scan-overrides.md"),
        `# phi-scan bypass log\n\n## Entries\n\n### ${untracked}\n\n`,
      );
      rmSync(join(root, violator), { force: true });
      spawnSync("git", ["rm", "-q", "--cached", violator], { cwd: root, shell: false });

      const r = runScannerIn(root, ["--allow-fixture", untracked]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toMatch(/enumerated and never read/);
      expect(r.stderr).toContain(`- ${untracked}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("all mode with EVERY target withdrawn: the observed-nothing floor answers, and NAMES them", () => {
    // THE CELL THE COMPLETENESS RULE CANNOT REACH, and the slice's refuter caught the
    // first draft claiming otherwise: withdrawing every target leaves `observed === 0`,
    // so the observed-nothing floor fires first and always will. That floor used to
    // name nothing, which made this one cell a WORSE diagnostic than the "every file
    // was excluded" invariant the slice deleted (which at least printed a count). It
    // now names the withdrawn paths, from the same difference the completeness rule
    // takes, so deleting that invariant cost nothing anywhere.
    const { root } = makeScratchRepo();
    try {
      writeFileSync(join(root, "src", "index.ts"), "export const v = 1;\n");
      writeFileSync(join(root, "test", "base.ts"), "export const ok = 1;\n");
      spawnSync("git", ["add", "-A"], { cwd: root, shell: false });
      spawnSync("git", ["commit", "-qm", "base"], { cwd: root, shell: false });
      const all = spawnSync("git", ["ls-files"], { cwd: root, encoding: "utf8", shell: false })
        .stdout.split("\n")
        .filter((p) => p.length > 0 && !p.toLowerCase().endsWith(".md"));
      writeFileSync(
        join(root, "phi-scan-overrides.md"),
        `# phi-scan bypass log\n\n## Entries\n${all.map((p) => `\n### ${p}\n`).join("")}\n`,
      );

      const r = runScannerIn(
        root,
        all.flatMap((p) => ["--allow-fixture", p]),
      );
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stdout).not.toMatch(/OK: no hits/);
      expect(r.stderr).toMatch(/observed no files/);
      // The finding: every withdrawn path is named, not merely counted.
      for (const p of all) expect(r.stderr).toContain(`- ${p}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("puts a FORCE-ADDED gitignored path in the completeness row, not the inert row", () => {
    // A draft of the cell map put this in the inert row, reasoning that the walk
    // drops a gitignored entry. It does not drop this one: `git check-ignore` is
    // INDEX-AWARE and does not report a tracked path as ignored, so the walk lists
    // it and the completeness rule is what refuses. The force-add test in the
    // reconciliation suite rests on the same fact, so a refactor to `--no-index`
    // reddens in both places.
    const { root } = scratchProbeCorpus();
    try {
      const rel = "src/generated.ts";
      writeFileSync(join(root, ".gitignore"), `${rel}\n`);
      writeFileSync(join(root, rel), "export const g = 1;\n");
      spawnSync("git", ["add", ".gitignore"], { cwd: root, shell: false });
      spawnSync("git", ["add", "-f", rel], { cwd: root, shell: false });
      spawnSync("git", ["commit", "-qm", "forced"], { cwd: root, shell: false });
      writeFileSync(
        join(root, "phi-scan-overrides.md"),
        `# phi-scan bypass log\n\n## Entries\n\n### ${rel}\n\n`,
      );

      const r = runScannerIn(root, ["--allow-fixture", rel]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toMatch(/enumerated and never read/);
      expect(r.stderr).not.toMatch(/matched no scanned file/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("puts a tracked `.md` in the INERT row: the walk never lists it", () => {
    // The other row, and the reason the two rules are not interchangeable. A `.md`
    // is exempt from the READ by a documented decision, so it is never a target and
    // there is nothing for a difference to catch: the flag names a path this run
    // does not enumerate, which is a claim `enforceObservation` makes before any
    // read and with the remedy that fits (check the path, drop the log entry).
    const { root } = scratchProbeCorpus();
    try {
      const rel = "test/notes.md";
      writeFileSync(join(root, rel), "# notes\n");
      spawnSync("git", ["add", "-A"], { cwd: root, shell: false });
      spawnSync("git", ["commit", "-qm", "notes"], { cwd: root, shell: false });
      writeFileSync(
        join(root, "phi-scan-overrides.md"),
        `# phi-scan bypass log\n\n## Entries\n\n### ${rel}\n\n`,
      );

      const r = runScannerIn(root, ["--allow-fixture", rel]);
      expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toMatch(/matched no scanned file/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // THE ONE EXCEPTION, the tolerated-vanish class, is pinned where its shim already
  // lives: see "tolerates an UNTRACKED file gone between enumeration and read", which
  // now also asserts that THIS rule stays silent over it. Keeping the two assertions
  // in one place is what stops either rule quietly re-deciding the other.

  it("NEGATIVE CONTROL: with the rule mutated out, both symptoms come back", () => {
    // The control that makes every case above mean something. The mutant is the
    // shipped scanner with exactly one line replaced, run over the same corpus.
    const { root, violator, decoy } = scratchProbeCorpus();
    try {
      const mutant = writeMutantScanner(root);
      const run = (args: string[]): RunResult => {
        const r = spawnSync(TSX_BIN, [join(root, mutant), ...args], {
          cwd: root,
          encoding: "utf8",
          shell: false,
        });
        return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      };

      // SYMPTOM 1, the one the drift probe reported: only the HITS code.
      const graded = run([violator, decoy, "--allow-fixture", decoy]);
      expect(graded.code, `stdout: ${graded.stdout} stderr: ${graded.stderr}`).toBe(1);
      expect(graded.stderr).not.toMatch(/enumerated and never read/);

      // SYMPTOM 2, the headline: a CLEAN verdict over a corpus carrying a live hit.
      const collapsed = run([violator, decoy, "--allow-fixture", violator]);
      expect(collapsed.code, `stdout: ${collapsed.stdout} stderr: ${collapsed.stderr}`).toBe(0);
      expect(collapsed.stdout).toMatch(/OK: no hits/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// A finding names the place and the rule, never the matched text
//
// The hit report goes to stderr, and in CI that is the log of a public repository. A
// real value the scan caught would be copied there, out of the file it was found in.
// So a finding carries the file, the location inside it and the rule that fired, and
// no text from the file.
//
// The fixtures sit in a throwaway repo and are named by repo-relative path, so every
// byte the scanner prints is its own wording or one of those two paths.
// ---------------------------------------------------------------------------

describe("phi-scan: a finding never carries the text it matched", () => {
  it("names the place and the rule for every detector, and prints none of the planted values", () => {
    const { root } = makeScratchRepo();
    try {
      // One planted value per detector, across both formats. Every one is invented, and
      // the digit strings and the email are assembled from parts for the reason `digits`
      // and `email` give.
      const planted = {
        surname: "Zzqxlarn",
        dob: "1977-07-07",
        ssn: digits("900", "55", "0001"),
        street: "742 Evergreen Terrace",
        phone: digits("312", "867", "5309"),
        dashedSsn: [digits("900"), digits("55"), digits("0003")].join("-"),
        emailAddress: email("avery", "realpharmacy", "org"),
        telecomSurname: "Kowalczyk",
        slashDob: "07/07/1977",
        patientId: digits("900", "55", "0002"),
        memberId: digits("30000", "1234"),
      };
      const script = "test/fixtures/script/planted.xml";
      const telecom = "test/fixtures/planted.ncpdp";
      writeFileSync(
        join(root, script),
        scriptMsg(
          `<Patient><HumanPatient><Name><LastName>${planted.surname}</LastName></Name>` +
            `<DateOfBirth><Date>${planted.dob}</Date></DateOfBirth>` +
            `<Identification><SocialSecurity>${planted.ssn}</SocialSecurity></Identification>` +
            `<Address><AddressLine1>${planted.street}</AddressLine1></Address>` +
            `<CommunicationNumber><Number>${planted.phone}</Number></CommunicationNumber>` +
            `</HumanPatient></Patient><MedicationPrescribed>` +
            `<Note>on file ${planted.dashedSsn}, reach ${planted.emailAddress}</Note>` +
            `</MedicationPrescribed>`,
        ),
      );
      writeFileSync(
        join(root, telecom),
        `${TELECOM_HEADER}${RS}AM01${FS}CB${planted.telecomSurname}${FS}C4${planted.slashDob}` +
          `${FS}CY${planted.patientId}${RS}AM04${FS}C2${planted.memberId}`,
      );

      const r = runScannerIn(root, [script, telecom]);
      const out = `${r.stdout}${r.stderr}`;
      expect(r.code, out).toBe(1);
      // PREMISE: eleven planted values, eleven hits. Each value was flagged, so its
      // absence below is the scanner withholding it and not a detector missing it.
      expect(r.stderr).toContain("[phi-scan] 11 hit(s) across 2 file(s) (2 file(s) scanned).");

      // THE RULE: no planted value reaches the output, as the file carries it or in the
      // digits-only form the date-of-birth detector compares.
      const needles = [...Object.values(planted), planted.dob.replace(/\D/g, "")];
      for (const needle of needles) {
        expect(out.toLowerCase()).not.toContain(needle.toLowerCase());
      }

      // And what IS printed, in full: for each file its path, then one line per finding
      // holding the location and the rule.
      expect(r.stderr).toContain(
        `[phi-scan] HIT: ${script}\n` +
          hitLine("<LastName>", NAME_RULE) +
          hitLine("<DateOfBirth>", DOB_RULE) +
          hitLine("<SocialSecurity>", "identifier (<SocialSecurity>) not in synthetic allow-list") +
          hitLine("<AddressLine1>", ADDRESS_RULE) +
          hitLine("<Number>", "phone number without the 555 fake-exchange convention") +
          hitLine("(ssn)", "dashed SSN pattern") +
          hitLine("(email)", "email with non-test domain") +
          `[phi-scan] HIT: ${telecom}\n` +
          hitLine("CB", NAME_RULE) +
          hitLine(
            "C4",
            "unrecognized date-of-birth shape in a DOB field (normalize to CCYYMMDD if synthetic)",
          ) +
          hitLine("CY", "patient identifier (CY) not in synthetic allow-list") +
          hitLine("C2", "cardholder / member id (C2) not in synthetic allow-list") +
          `[phi-scan] 11 hit(s) across 2 file(s) (2 file(s) scanned).`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
