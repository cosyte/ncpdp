import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ON_DENO, tsx } from "../_helpers/runtime.js";

import {
  ALLOWED_BUMPS,
  APPROVED_BUMPS,
  BREAK_PREFIX,
  CALLER_MARKER,
  ChangesetScanRefusal,
  checkChangesetText,
  isApprovedBump,
  isChangesetFile,
  OWN_PACKAGE,
  scanChangesetDir,
} from "../../scripts/changeset-bumps.js";

/**
 * Every case here SEEDS the violation and requires the checker to name it. A gate that asserts it
 * can detect is documentation; the rules this guards (a bump type other than `patch`, a file whose
 * declaration cannot be read, and a change a caller must act on that does not say what to edit) are each a few
 * words in a file nobody re-reads, so the question is not whether the rule is written down but
 * whether it fires.
 *
 * SEEDED IN AN OS TEMP DIRECTORY, NEVER IN THE REPO. `.changeset/` is read by Changesets itself
 * and by a required check; writing a deliberately broken changeset into it to test tooling is how
 * a stray file ends up in a release. That is why the rules are pure functions over a directory
 * path rather than hardcoded to the repo's own, and why the command around them takes no argument.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const VALID = `---\n"${OWN_PACKAGE}": patch\n---\n\nA real fix a consumer can observe.\n`;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ncpdp-changeset-bumps-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const seed = (name: string, text: string): void => {
  writeFileSync(join(dir, name), text);
};

describe("changeset bump guard: the subject", () => {
  it("checks every .md except README.md, and nothing else", () => {
    expect(isChangesetFile("brown-jars-shave.md")).toBe(true);
    expect(isChangesetFile("README.md")).toBe(false);
    expect(isChangesetFile("config.json")).toBe(false);
    expect(isChangesetFile("pre.json")).toBe(false);
  });

  it("does not trip on the non-changeset files that share the directory", () => {
    seed("README.md", "# Changesets\n\nGuidance prose, not a changeset. No frontmatter at all.\n");
    seed("config.json", '{\n  "changelog": "@changesets/cli/changelog"\n}\n');
    seed("good.md", VALID);
    const scan = scanChangesetDir(dir);
    expect(scan.problems).toEqual([]);
    expect(scan.checked).toEqual(["good.md"]);
    expect(scan.entries).toHaveLength(3);
  });

  it("reports zero pending changesets as OK over zero, not as a refusal", () => {
    // Deliberately unlike the PHI scanner and the attw gate next door, both of which refuse an
    // empty target set. An empty `.changeset/` is the normal state in the hours after a release,
    // so refusing on it would red a clean tree. A MISSING directory still refuses, below.
    seed("README.md", "# Changesets\n");
    const scan = scanChangesetDir(dir);
    expect(scan.problems).toEqual([]);
    expect(scan.checked).toEqual([]);
  });

  it("refuses a missing directory rather than reporting a clean scan of nothing", () => {
    expect(() => scanChangesetDir(join(dir, "does-not-exist"))).toThrow(ChangesetScanRefusal);
  });
});

describe("changeset bump guard: the bump type", () => {
  it("accepts patch, and patch only", () => {
    expect([...ALLOWED_BUMPS]).toEqual(["patch"]);
    expect(checkChangesetText("x.md", `---\n"${OWN_PACKAGE}": patch\n---\n\nSummary.\n`)).toEqual(
      [],
    );
  });

  it("names the file and the value it found for a minor, and says every release is a patch", () => {
    // Below 1.0 every release is a patch, a break included. A `minor` here would move the version
    // off the patch line without the decision that is supposed to precede it.
    const problems = checkChangesetText("x.md", `---\n"${OWN_PACKAGE}": minor\n---\n\nSummary.\n`);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(".changeset/x.md");
    expect(problems[0]).toContain('"minor"');
    expect(problems[0]).toContain("every release is a patch");
  });

  it("names the file and the value it found for a major", () => {
    const problems = checkChangesetText("x.md", `---\n"${OWN_PACKAGE}": major\n---\n\nSummary.\n`);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(".changeset/x.md");
    expect(problems[0]).toContain('"major"');
    expect(problems[0]).toContain("1.0.0");
  });

  it("tolerates surrounding whitespace on an otherwise good declaration", () => {
    // A trailing space is a typo, not a different bump type, and reddening on it would teach
    // authors that the gate is noise. The value is trimmed before it is compared; the SET it is
    // compared against is what does the work.
    expect(
      checkChangesetText("x.md", `---\n"${OWN_PACKAGE}":   patch  \n---\n\nSummary.\n`),
    ).toEqual([]);
  });

  it("names the file and the value it found for any other bump type", () => {
    for (const bump of ["minor", "none", "premajor", "Patch", "PATCH", "patchy", "0.1.0", ""]) {
      const problems = checkChangesetText(
        "x.md",
        `---\n"${OWN_PACKAGE}": ${bump}\n---\n\nSummary.\n`,
      );
      expect(problems.length, `bump ${JSON.stringify(bump)} was accepted`).toBeGreaterThan(0);
      expect(problems.join("\n")).toContain(".changeset/x.md");
    }
  });

  it("names the file and the package for a foreign package name", () => {
    const problems = checkChangesetText("x.md", `---\n"@cosyte/hl7": patch\n---\n\nSummary.\n`);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(".changeset/x.md");
    expect(problems[0]).toContain("@cosyte/hl7");
    expect(problems[0]).toContain(OWN_PACKAGE);
  });

  it("catches a bad line among good ones rather than stopping at the first", () => {
    const problems = checkChangesetText(
      "x.md",
      `---\n"${OWN_PACKAGE}": patch\n"@cosyte/hl7": major\n---\n\nSummary.\n`,
    );
    // One for the foreign package, one for the bump type. Both on the same line, both reported.
    expect(problems).toHaveLength(2);
  });

  it("reads an unquoted package name, which a hand-edited file often has", () => {
    expect(checkChangesetText("x.md", `---\n${OWN_PACKAGE}: patch\n---\n\nSummary.\n`)).toEqual([]);
    const problems = checkChangesetText("x.md", `---\n${OWN_PACKAGE}: major\n---\n\nSummary.\n`);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('"major"');
  });
});

describe("changeset bump guard: a release approved off the patch line", () => {
  const APPROVED = "faithful-emit-and-prefixed-names.md";
  const MINOR = `---\n"${OWN_PACKAGE}": minor\n---\n\nSummary.\n`;
  const MAJOR = `---\n"${OWN_PACKAGE}": major\n---\n\nSummary.\n`;

  it("names exactly one approval: the 0.1.9 to 0.2.0 minor", () => {
    expect([...APPROVED_BUMPS]).toEqual([
      [APPROVED, { bump: "minor", from: "0.1.9", to: "0.2.0" }],
    ]);
  });

  it("admits the approved changeset declaring minor at 0.1.9", () => {
    expect(isApprovedBump(APPROVED, "minor", "0.1.9")).toBe(true);
    expect(checkChangesetText(APPROVED, MINOR, "0.1.9")).toEqual([]);
  });

  it("still refuses a different minor changeset at the same version", () => {
    expect(isApprovedBump("another-minor.md", "minor", "0.1.9")).toBe(false);
    const problems = checkChangesetText("another-minor.md", MINOR, "0.1.9");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('declares bump type "minor"');
  });

  it("still refuses the approved changeset declaring a bump it was not approved for", () => {
    expect(checkChangesetText(APPROVED, MAJOR, "0.1.9")).toHaveLength(1);
    expect(
      checkChangesetText(APPROVED, `---\n"${OWN_PACKAGE}": none\n---\n\nS.\n`, "0.1.9"),
    ).toHaveLength(1);
  });

  it("refuses the approved changeset once the version has moved, or with no version read", () => {
    expect(checkChangesetText(APPROVED, MINOR, "0.2.0")).toHaveLength(1);
    expect(checkChangesetText(APPROVED, MINOR)).toHaveLength(1);
  });

  it("applies through a directory scan with the version it is given", () => {
    seed(APPROVED, MINOR);
    seed("another-minor.md", MINOR);
    const scan = scanChangesetDir(dir, "0.1.9");
    expect(scan.problems).toHaveLength(1);
    expect(scan.problems[0]).toContain(".changeset/another-minor.md");
  });
});

describe("changeset bump guard: a change a caller must act on says what to edit", () => {
  // A break ships in a patch, so a caret range does not protect a consumer and the summary is the
  // only warning they get. Such a summary carries a paragraph that opens with the marker
  // `What a caller must change:` and says what to edit; a summary that opens with "Breaking" or
  // "Narrowing" must carry it, and a change that needs nothing from callers carries no marker.
  const withSummary = (summary: string): string =>
    `---\n"${OWN_PACKAGE}": patch\n---\n\n${summary}\n`;

  it("names the marker it asks for", () => {
    expect(CALLER_MARKER).toBe("What a caller must change:");
  });

  it("matches the two opening words the guide names, in any case", () => {
    expect(BREAK_PREFIX.test("Breaking: x")).toBe(true);
    expect(BREAK_PREFIX.test("Narrowing: x")).toBe(true);
    expect(BREAK_PREFIX.test("breaking change to x")).toBe(true);
    expect(BREAK_PREFIX.test("Breakingly fast")).toBe(false);
    expect(BREAK_PREFIX.test("Fixes a breaking bug")).toBe(false);
  });

  for (const word of ["Breaking", "Narrowing", "breaking"]) {
    it(`refuses a ${word} summary with no marker paragraph, naming the file`, () => {
      const problems = checkChangesetText(
        "x.md",
        withSummary(`${word}: \`parseTelecom\` no longer accepts a Buffer.`),
      );
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(".changeset/x.md");
      expect(problems[0]).toContain(CALLER_MARKER);
    });
  }

  it("finds the break word behind markdown: bold, italic, heading, quote, list, whitespace", () => {
    for (const summary of [
      "**Breaking**: `parseTelecom` no longer accepts a Buffer.",
      "**Breaking:** `parseTelecom` no longer accepts a Buffer.",
      "_Narrowing_: a blank qualifier now warns.",
      "*Breaking* the Buffer overload is gone.",
      "## Breaking\n\nthe Buffer overload is gone.",
      "> Breaking: the Buffer overload is gone.",
      "- Breaking: the Buffer overload is gone.",
      "  \t**Narrowing** a blank qualifier now warns.",
      "`Breaking` the Buffer overload is gone.",
    ]) {
      expect(BREAK_PREFIX.test(summary), summary).toBe(true);
      const problems = checkChangesetText("x.md", withSummary(summary));
      expect(problems, summary).toHaveLength(1);
      expect(problems[0], summary).toContain(CALLER_MARKER);
    }
    expect(BREAK_PREFIX.test("**Breakingly** fast")).toBe(false);
    expect(BREAK_PREFIX.test("**Fixes** a breaking bug")).toBe(false);
  });

  it("accepts a marker paragraph that says what to edit, in any emphasis, on its line or the next", () => {
    for (const summary of [
      "The code `A` is now `B`.\n\nWhat a caller must change: replace `A` with `B`.",
      "**Breaking**: the Buffer overload is gone.\n\nWhat a caller must change: pass a string.",
      "_Narrowing_: a blank qualifier now warns.\n\n**What a caller must change:** branch on it.",
      "`parseTelecom` takes a string.\n\nWhat a caller must change:\n  pass `buf.toString()`.",
      "Renamed X to Y.\n\nwhat a caller must change: rename your import.",
    ]) {
      expect(checkChangesetText("x.md", withSummary(summary)), summary).toEqual([]);
    }
  });

  it("does not count a marker inside a fenced code block", () => {
    const fenced =
      "Breaking: the Buffer overload is gone.\n\n```\nWhat a caller must change: pass it.\n```";
    expect(checkChangesetText("x.md", withSummary(fenced))).toHaveLength(1);
    const tilde = "Breaking: gone.\n\n~~~\nWhat a caller must change: pass a string.\n~~~";
    expect(checkChangesetText("x.md", withSummary(tilde))).toHaveLength(1);
    const both = `${fenced}\n\nWhat a caller must change: pass a string.`;
    expect(checkChangesetText("x.md", withSummary(both))).toEqual([]);
  });

  it("refuses the marker with nothing after it", () => {
    const problems = checkChangesetText(
      "x.md",
      withSummary("The code `A` is now `B`.\n\nWhat a caller must change:"),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("nothing after it");
  });

  it("refuses a marker that says no edit is needed", () => {
    for (const answer of ["nothing.", "None", "**nothing**", "n/a", "no change"]) {
      const problems = checkChangesetText(
        "x.md",
        withSummary(`Fixes the reader.\n\nWhat a caller must change: ${answer}`),
      );
      expect(problems, answer).toHaveLength(1);
      expect(problems[0], answer).toContain("carries no marker at all");
    }
  });

  it("refuses the marker inside a paragraph instead of opening one", () => {
    const problems = checkChangesetText(
      "x.md",
      withSummary("The code `A` is now `B`. What a caller must change: replace `A` with `B`."),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("opens its own paragraph");
  });

  it("refuses the old What to do label and names the marker that replaced it", () => {
    for (const summary of [
      "Breaking: the Buffer overload is gone. What to do: pass a string.",
      "The code `A` is now `B`.\n\n**What to do:** replace `A` with `B`.",
    ]) {
      const problems = checkChangesetText("x.md", withSummary(summary));
      expect(
        problems.some((p) => p.includes("What to do:")),
        summary,
      ).toBe(true);
      expect(
        problems.some((p) => p.includes(CALLER_MARKER)),
        summary,
      ).toBe(true);
    }
  });

  it("asks nothing of a summary with no marker and no break word", () => {
    expect(checkChangesetText("x.md", withSummary("Fixes a breaking bug in the reader."))).toEqual(
      [],
    );
  });
});

describe("changeset bump guard: a file it cannot read is a failure, never a skip", () => {
  // THIS IS THE RULE THAT MAKES THE FIRST ONE WORTH ANYTHING. A parser that skips what it cannot
  // understand reports "all clean" over the one file where a wrong bump is hiding. Every shape
  // below must be REPORTED BY NAME, and the surrounding files must still be reported as clean, so
  // a malformed file cannot be confused with an absent one.
  const malformed: ReadonlyArray<readonly [string, string]> = [
    ["no frontmatter at all", "Just a summary, no frontmatter.\n"],
    ["frontmatter that does not start at line 1", `\n---\n"${OWN_PACKAGE}": patch\n---\n`],
    ["an unterminated block", `---\n"${OWN_PACKAGE}": patch\n\nSummary with no closing fence.\n`],
    ["an empty block", "---\n---\n\nSummary.\n"],
    ["a whitespace-only block", "---\n   \n\t\n---\n\nSummary.\n"],
    ["a line with no colon", `---\n${OWN_PACKAGE} patch\n---\n\nSummary.\n`],
    ["a bare value with no key", "---\n: patch\n---\n\nSummary.\n"],
    ["an empty file", ""],
  ];

  for (const [label, text] of malformed) {
    it(`reports ${label} by name`, () => {
      const problems = checkChangesetText("broken.md", text);
      expect(problems.length, `${label} was skipped`).toBeGreaterThan(0);
      expect(problems.join("\n")).toContain(".changeset/broken.md");
    });
  }

  it("reports the malformed file and still checks the rest of the directory", () => {
    seed("good.md", VALID);
    seed("broken.md", "no frontmatter here\n");
    seed("major.md", `---\n"${OWN_PACKAGE}": major\n---\n\nSummary.\n`);
    const scan = scanChangesetDir(dir);
    expect(scan.checked).toEqual(["broken.md", "good.md", "major.md"]);
    const joined = scan.problems.join("\n");
    expect(joined).toContain(".changeset/broken.md");
    expect(joined).toContain(".changeset/major.md");
    expect(joined).not.toContain(".changeset/good.md");
    expect(scan.problems).toHaveLength(2);
  });
});

describe("changeset bump guard: the command", () => {
  // End to end through the real script against the real `.changeset/`, so the wiring is proved and
  // not just the logic: the command resolves its own subject, and today's tree is clean.
  // Skipped under Deno, whose `node` runs the script itself and does not resolve its `.js` imports
  // to the `.ts` files beside them as `tsx` does.
  it.skipIf(ON_DENO)("exits 0 over this repository's own changesets", () => {
    const r = spawnSync(...tsx(["scripts/check-changeset-bumps.ts"]), {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain("check-changeset-bumps: OK");
    // The report carries its denominators: an OK is worthless without the number it is an OK over.
    expect(r.stdout).toMatch(/\d+ changeset file\(s\) checked, of \d+ entr/);
  });
});
