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
 * the committed corpus that `pnpm phi-scan` sweeps.
 *
 * MOST CASES CALL THE SCANNER'S OWN `scan` IN THIS PROCESS (`runScannerIn`), with the
 * repository and the arguments the command would take from its working directory and
 * argv. It is the function the command runs, over the same engine, so it prints the
 * same report and returns the same code; starting Node and compiling the script once
 * per scan was most of this file's time. The scanner is still SPAWNED (`spawnScanner`,
 * array args, no shell) for what only a process shows: the committed corpus, the three
 * exit codes, `--staged`, a refused argument, a missing allow-list, a missing engine,
 * and the entry guard. "The command and `scan` agree" holds the two together.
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

import { describe as suite, it, expect, beforeAll, afterAll, vi } from "vitest";

import { scan as runScan } from "../../scripts/phi-scan.js";
import { ON_DENO, ON_WINDOWS, tsx } from "../_helpers/runtime.js";
import { spawnSync } from "node:child_process";
import {
  writeFileSync,
  mkdtempSync,
  mkdirSync,
  existsSync,
  rmSync,
  symlinkSync,
  readFileSync,
  copyFileSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const REPO_ROOT = process.cwd();
const SCANNER_PATH = join(REPO_ROOT, "scripts", "phi-scan.ts");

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

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run the scanner's command in `cwd`, which it treats as the repo root. */
function spawnScanner(cwd: string, args: string[], script = SCANNER_PATH): RunResult {
  const r = spawnSync(...tsx([script, ...args]), { cwd, encoding: "utf8", shell: false });
  return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** Run the same scan over `repoRoot` in this process, and take what it prints to each stream. */
function runScannerIn(repoRoot: string, argv: string[]): RunResult {
  const printed = { stdout: "", stderr: "" };
  const spies = (["stdout", "stderr"] as const).map((name) =>
    vi.spyOn(process[name], "write").mockImplementation((chunk) => {
      printed[name] += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }),
  );
  try {
    return { code: runScan({ repoRoot, argv }), ...printed };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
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
 * The sentence the shared engine prints for each rule an NCPDP detector finding names, keyed by
 * the rule the local scanner used to print. The floor's own rules (`(ssn)`, `(email)`) print their
 * reason as given and are not in this table.
 */
const ENGINE_SENTENCES: Readonly<Record<string, string>> = {
  "person-name token not in synthetic allow-list":
    "person name not declared synthetic in the allow-list",
  "date of birth not in synthetic allow-list":
    "date of birth not declared synthetic in the allow-list",
  "street address not in synthetic allow-list": "address not declared synthetic in the allow-list",
  "identifier not in synthetic allow-list": "identifier not declared synthetic in the allow-list",
  "phone number outside the fictional block":
    "phone number outside the fictional block 555-0100 to 555-0199",
};

/**
 * One line of a hit report, exactly as the scanner prints it: the place and the rule,
 * and nothing else. A finding never carries the text it matched, so a case that proves
 * a detector fired anchors on this line and never on the token it planted. A detector
 * finding names the detector, `ncpdp`; a finding of the engine's floor does not.
 */
function hitLine(location: string, rule: string): string {
  const sentence = ENGINE_SENTENCES[rule];
  return sentence === undefined
    ? `  segment=${location} (${rule})\n`
    : `  segment=${location} (${sentence}, detector ncpdp)\n`;
}

/** The rule a name token outside the allow-list is reported under. */
const NAME_RULE = "person-name token not in synthetic allow-list";
/** The rule a date of birth outside the allow-list is reported under. */
const DOB_RULE = "date of birth not in synthetic allow-list";
/** The rule a street line outside the allow-list is reported under. */
const ADDRESS_RULE = "street address not in synthetic allow-list";
/** The rule an all-digit identifier outside the allow-list is reported under. */
const ID_RULE = "identifier not in synthetic allow-list";
/** The rule a phone number outside the fictional block is reported under. */
const PHONE_RULE = "phone number outside the fictional block";

/**
 * Skipped on Windows, every test in this file: many build POSIX fixtures (symbolic links, a
 * FIFO). The scanner is this repository's own tooling, not the library, and it runs on Linux in
 * CI and in the pre-commit hook.
 */
const describe = suite.skipIf(ON_WINDOWS);

// Each temp directory is resolved, because the scanner refuses a path that is or passes through a
// symbolic link, and on some hosts the tmpdir is one (macOS reports `/var/folders/...`, a link
// into `/private`).
beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ncpdp-phi-scan-")));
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
    const r = spawnScanner(REPO_ROOT, []);
    expect(r.code, `stderr: ${r.stderr}`).toBe(0);
    expect(r.stdout).toMatch(/OK: no hits/);
    // The engine refuses a scan that observed nothing, so OK here is over a read corpus;
    // "scan roots" below seeds a violator into that corpus and requires it to red.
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
    expect(r.stderr).toContain(hitLine("<LastName>", NAME_RULE));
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
    expect(r.stderr).toContain(hitLine("<SocialSecurity>", ID_RULE));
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
    expect(r.stderr).toContain(hitLine("<CardholderID>", ID_RULE));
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
    expect(r.stderr).toMatch(/segment=C4/);
  });

  it("catches a bare-numeric cardholder id in C2", () => {
    const id = digits("30000", "1234");
    const r = scan("member.ncpdp", `${TELECOM_HEADER}${RS}AM04${FS}C2${id}`);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(hitLine("C2", ID_RULE));
  });

  it("catches an SSN-shaped patient id in CY", () => {
    const ssn = digits("900", "55", "0002");
    const r = scan("patid.ncpdp", `${TELECOM_HEADER}${RS}AM01${FS}CY${ssn}`);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(hitLine("CY", ID_RULE));
  });

  it("catches a street address in CM and a non-555 phone in CQ", () => {
    const phone = digits("312", "867", "5309");
    const r = scan(
      "addr.ncpdp",
      `${TELECOM_HEADER}${RS}AM01${FS}CM742 Evergreen Terrace${FS}CQ${phone}`,
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(hitLine("CM", ADDRESS_RULE));
    expect(r.stderr).toMatch(/segment=CQ/);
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
    expect(first.r.stderr).toMatch(/segment=<LastName>/);
    expect(first.r.stderr).toMatch(/segment=<FirstName>/);
    for (const { ext, r } of results) {
      expect(r.code, `.${ext} diverged; stderr: ${r.stderr}`).toBe(first.r.code);
      // Compare the hit lines themselves, not just the exit code: a scan routed to
      // the WRONG NCPDP format also exits 1 whenever the shape pass finds anything.
      const locations = (s: string): string[] =>
        [...s.matchAll(/^ {2}segment=(\S+)/gm)].map((m) => m[1] ?? "").sort();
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
    expect(first.r.stderr).toMatch(/segment=CB/);
    expect(first.r.stderr).toMatch(/segment=C4/);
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
    expect(r.stderr).toMatch(/segment=<LastName>/);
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

/** Sorted `segment=` values from a run, the same comparison the extension
 * differential above uses: an exit code alone cannot tell a structural hit from a
 * shape hit, and a wrongly-routed scan still exits 1 whenever the shape pass fires. */
function hitLocations(stderr: string): string[] {
  return [...stderr.matchAll(/^ {2}segment=(\S+)/gm)].map((m) => m[1] ?? "").sort();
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

// ---------------------------------------------------------------------------
// What the scan reads, and what it refuses, is the shared engine's: enumeration, the
// --staged route, the scan roots, the bytes git carries, the unmerged stages, the
// observed-nothing floor, the completeness rule and --allow-fixture. Those are proved
// by the engine's own tests in @cosyte/script-utils. This suite proves the NCPDP
// detectors and that this repository wires the engine to them.
// ---------------------------------------------------------------------------

const PADDING = Array.from({ length: 60 }, (_, i) => `  <Filler>padding line ${i}</Filler>`).join(
  "\n",
);

/**
 * Build a throwaway git repo the scanner can run inside: its own allow-list, an
 * empty override log, and a git identity. Staged-mode needs a real git index, and
 * mutating THIS repo's index from a test is not an acceptable way to get one.
 */
function makeScratchRepo(): { root: string; git: (...a: string[]) => string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ncpdp-phi-scan-repo-")));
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
      const r = spawnScanner(root, ["--staged"]);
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
});

// ---------------------------------------------------------------------------
// The command itself, and that it agrees with the function most cases call
// ---------------------------------------------------------------------------

describe("phi-scan: the command and `scan` agree", () => {
  const DIRTY = "test/fixtures/script/dirty.xml";

  /** Run `fn` in a scratch repo with one clean file per root and, if asked, one violator, all staged. */
  function inRepo(dirty: boolean, fn: (root: string) => void): void {
    const { root, git } = makeScratchRepo();
    try {
      writeFileSync(join(root, "src", "index.ts"), "export const a = 1;\n");
      writeFileSync(join(root, "test", "fixtures", "script", "clean.xml"), "<Message/>\n");
      if (dirty) writeFileSync(join(root, DIRTY), VIOLATOR);
      git("add", "-A");
      fn(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it.each([
    ["a clean sweep", 0, []],
    ["a clean stage", 0, ["--staged"]],
    ["hits on the sweep", 1, []],
    ["hits in the pre-commit route", 1, ["--staged"]],
    ["hits in a named path", 1, [DIRTY]],
    ["a named path that does not exist", 2, ["test/absent.xml"]],
    ["a bypass the log does not record", 2, ["--allow-fixture", "src/index.ts"]],
  ])("%s exits %i, byte for byte the same", (_, code, args) => {
    inRepo(code === 1, (root) => {
      const spawned = spawnScanner(root, args);
      expect(spawned.code, `stderr: ${spawned.stderr}`).toBe(code);
      expect(spawned).toEqual(runScannerIn(root, args));
    });
  });

  it("refuses at 2 when the allow-list is missing", () => {
    inRepo(true, (root) => {
      rmSync(join(root, "scripts", "phi-allow-list.txt"));
      const r = spawnScanner(root, []);
      expect(r.code, `stderr: ${r.stderr}`).toBe(2);
      expect(r.stderr).toContain("allow-list not found");
      expect(r).toEqual(runScannerIn(root, []));
    });
  });

  it("exits 1 with no report when the engine is not installed", () => {
    // The engine is a static import, so the runtime ends the process before the scan starts. It
    // blocks the commit, though 1 also means hits.
    inRepo(false, (root) => {
      // Empty, and there so that Bun looks no further: with no such directory it installs the package.
      mkdirSync(join(root, "node_modules"));
      writeFileSync(join(root, "package.json"), '{ "type": "module" }\n');
      const script = join(root, "scripts", "phi-scan.ts");
      copyFileSync(SCANNER_PATH, script);
      const r = spawnScanner(root, [], script);
      expect(r.code, `stderr: ${r.stderr}`).toBe(1);
      expect(r.stderr).toContain("@cosyte/script-utils");
      expect(r.stderr).not.toContain("HIT:");
      expect(r.stdout).not.toContain("OK");
    });
  });

  // The script decides whether it is the command by comparing paths. If it decided wrongly it would
  // scan nothing and exit 0, which is "clean", so each other way to name it runs over a violator.
  //
  // Skipped on Deno, where neither way reaches the comparison: Deno looks for the engine beside the
  // link and does not find it, and will not start a file named without its extension.
  it.skipIf(ON_DENO)("still scans when it is started through a symbolic link", () => {
    inRepo(true, (root) => {
      const link = join(mkdtempSync(join(dir, "link-")), "linked-phi-scan.ts");
      symlinkSync(SCANNER_PATH, link);
      const r = spawnScanner(root, [], link);
      expect(r.code, `stderr: ${r.stderr}`).toBe(1);
      expect(r.stderr).toContain(`HIT: ${DIRTY}`);
      expect(r).toEqual(runScannerIn(root, []));
    });
  });

  it.skipIf(ON_DENO)("still scans when it is started by its path without the extension", () => {
    inRepo(true, (root) => {
      const r = spawnScanner(root, [], SCANNER_PATH.replace(/\.ts$/, ""));
      expect(r.code, `stderr: ${r.stderr}`).toBe(1);
      expect(r.stderr).toContain(`HIT: ${DIRTY}`);
      expect(r).toEqual(runScannerIn(root, []));
    });
  });

  it("carries nothing from one scan into the next in the same process", () => {
    inRepo(true, (dirty) => {
      const first = runScannerIn(dirty, []);
      expect(first.code).toBe(1);
      inRepo(false, (clean) => {
        const r = runScannerIn(clean, []);
        expect(r.code, `stderr: ${r.stderr}`).toBe(0);
        expect(r.stderr).toBe("");
      });
      expect(runScannerIn(dirty, [])).toEqual(first);
    });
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
      expect(r.stderr).toContain("[phi-scan] 11 hit(s) across 2 file(s).");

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
          hitLine("(ssn) line 4", "dashed SSN pattern") +
          hitLine("(email) line 4", "email with non-test domain") +
          hitLine("<LastName>", NAME_RULE) +
          hitLine("<DateOfBirth>", DOB_RULE) +
          hitLine("<SocialSecurity>", ID_RULE) +
          hitLine("<AddressLine1>", ADDRESS_RULE) +
          hitLine("<Number>", PHONE_RULE) +
          `[phi-scan] HIT: ${telecom}\n` +
          hitLine("CB", NAME_RULE) +
          hitLine("C4", DOB_RULE) +
          hitLine("CY", ID_RULE) +
          hitLine("C2", ID_RULE) +
          `[phi-scan] 11 hit(s) across 2 file(s).`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("phi-scan: a start that names no script file still scans", { timeout: 60_000 }, () => {
  // The script asks `process.argv[1]` whether it is the command. In each start below that names no
  // file, so the answer has to be yes: a no exits 0 with nothing scanned, which reads as clean.
  const startRoots: string[] = [];

  afterAll(() => {
    for (const root of startRoots) rmSync(root, { recursive: true, force: true });
  });

  /** Start tsx with `args` in a repository that holds this scanner, its engine and one violator. */
  function startOverViolator(
    args: readonly string[],
    input = "",
  ): { code: number | null; stdout: string; stderr: string } {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "phi-scan-start-"));
    startRoots.push(root);
    // A folder with the script's name, which `scripts/phi-scan` then names in place of the script.
    for (const folder of ["scripts/phi-scan", "src", "test/fixtures", "docs-content"]) {
      mkdirSync(join(root, folder), { recursive: true });
    }
    for (const name of ["package.json", "scripts/phi-scan.ts", "scripts/phi-allow-list.txt"]) {
      copyFileSync(join(process.cwd(), name), join(root, name));
    }
    symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"), "junction");
    const files = {
      ".gitignore": "node_modules\n",
      "README.md": "# Placeholder\n",
      "docs-content/page.md": "# Placeholder\n",
      "src/ordinary.ts": "export const answer = 42;\n",
      "test/fixtures/ordinary.txt": "placeholder\n",
      "test/importer.ts": 'import "../scripts/phi-scan.ts";\n',
      "test/violator.ts": `export const id = "${["123", "45", "6789"].join("-")}";\n`,
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    for (const step of [
      ["init", "-q"],
      ["add", "."],
      [...identity, "-c", "commit.gpgsign=false", "commit", "-qm", "base"],
    ]) {
      const done = spawnSync("git", step, { cwd: root, encoding: "utf8" });
      expect(done.status, done.stderr).toBe(0);
    }
    const tsx = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
    const run = spawnSync(process.execPath, [tsx, ...args], {
      cwd: root,
      encoding: "utf8",
      input,
      timeout: 30_000,
    });
    return { code: run.status, stdout: run.stdout, stderr: run.stderr };
  }

  function expectReport(run: { code: number | null; stdout: string; stderr: string }): void {
    expect(run.code, `${run.stdout}${run.stderr}`).toBe(1);
    expect(run.stderr).toContain("HIT: test/violator.ts");
  }

  // Skipped on Deno, which will not start a folder's name.
  it.skipIf("Deno" in globalThis)(
    "by its name without the extension, beside a folder of that name",
    () => {
      expectReport(startOverViolator(["scripts/phi-scan"]));
    },
  );

  // Skipped on Bun and Deno, where tsx given no argument never reads its standard input.
  it.skipIf("Deno" in globalThis || process.versions["bun"] !== undefined)(
    "from standard input, with no argument",
    () => {
      const source = readFileSync(join(process.cwd(), "scripts", "phi-scan.ts"), "utf8");
      expectReport(startOverViolator([], source));
    },
  );

  // Skipped on Deno, which does not load the module: it ignores `--import` beside `-e`, and it has no
  // `import()` in the inline script it runs for tsx.
  it.skipIf("Deno" in globalThis)("by --import, ahead of an inline script", () => {
    expectReport(startOverViolator(["--import", "./scripts/phi-scan.ts", "-e", "0"]));
  });

  it.skipIf("Deno" in globalThis)("by an import() in an inline script", () => {
    expectReport(startOverViolator(["-e", 'import("./scripts/phi-scan.ts")']));
  });

  it("but scans nothing when another script file imports it", () => {
    const run = startOverViolator(["test/importer.ts"]);
    expect(run.code, run.stderr).toBe(0);
    // Node may warn here about tsx itself, so only the scanner's own output is looked for.
    expect(run.stdout + run.stderr).not.toContain("[phi-scan]");
  });
});
