import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

import { afterAll, beforeAll, describe as suite, expect, it } from "vitest";

import { ON_WINDOWS, UNDER_MUTATION } from "./_helpers/runtime.js";

import {
  docSnippetSuite,
  extractRunnableSnippets,
  runSnippet,
} from "@cosyte/vitest-config/snippets";

import {
  compileErrors,
  compileEachErrors,
  fences,
  fixturesByContent,
  messageLiterals,
} from "./_helpers/first-use.js";

import * as packageRoot from "../src/index.js";

/**
 * Doc/code-agreement gate. Every TypeScript and JavaScript sample on a hand-written page of
 * `docs-content/` is extracted and executed, and its inline `// =>` assertions are checked, so a
 * documented example can never silently drift from the shipped code (the documentation analog of
 * the parser conformance runners). Blocks tagged ` ```ts runnable throws ` must throw. A sample that
 * cannot run says why in its fence (` ```js no-run <reason> `), and a test below refuses a sample
 * that does neither. The runner strips types without checking them, so a second test below compiles
 * every TypeScript sample against the package's types.
 *
 * The pages under `docs-content/api/` are generated from the TSDoc comments in `src/` by
 * `cosyte-docs-reference`, and their `@example` blocks are fragments written for an editor's
 * tooltip (many use an undeclared `raw`), so they are not part of this suite: only the top-level
 * pages are passed in.
 *
 * NCPDP ships two structurally unrelated standards under four subpaths, so a snippet imports the
 * exact subpath a consumer would (`@cosyte/ncpdp`, `/script`, `/telecom`, `/common`, `/profiles`).
 * The runnable blocks stay on the deterministic, in-process readers/serializers: `parseScript`,
 * `parseTelecom`, `claim`, and friends; nothing here opens a socket or reads a real feed.
 *
 * Snippets resolve against the **built** artifacts, not the source tree, so they exercise exactly
 * what an installer loads (self-contained bundles, no internal `.js`→`.ts` resolution). The shared CI
 * gate runs `test` before `build`, so we provision `dist/` on demand here rather than assuming order.
 */
const root = join(import.meta.dirname, "..");

/** Map each published subpath to its built ESM entry. */
const SUBPATHS: Record<string, string> = {
  "@cosyte/ncpdp": join(root, "dist", "index.mjs"),
  "@cosyte/ncpdp/script": join(root, "dist", "script", "index.mjs"),
  "@cosyte/ncpdp/telecom": join(root, "dist", "telecom", "index.mjs"),
  "@cosyte/ncpdp/common": join(root, "dist", "common", "index.mjs"),
  "@cosyte/ncpdp/profiles": join(root, "dist", "profiles", "index.mjs"),
};

/**
 * Skipped on Windows, every test in this file: the shared snippet suite imports each built entry
 * by its absolute path, which Node's loader refuses on Windows as a URL with the drive letter for
 * its scheme. The pages are the same bytes on every system, and the samples run
 * against the built package on Linux and macOS, and under Bun and Deno.
 */
const describe = suite.skipIf(ON_WINDOWS);

beforeAll(() => {
  if (ON_WINDOWS) return;
  // Under mutation the build is made once, in StrykerJS's first run, from the sources it has
  // already rewritten to switch mutants on, and every mutant run reuses it: rebuilding it for each
  // one made the run's length, not the mutant, decide whether a mutant timed out.
  if (UNDER_MUTATION && existsSync(SUBPATHS["@cosyte/ncpdp"] ?? "")) return;
  // On Windows `pnpm` is a `.cmd` shim, which Node starts only through a shell.
  execFileSync("pnpm", ["build"], {
    cwd: root,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
}, 120_000);

/**
 * The snippet harness strips types without checking them, so compiling is checked separately, the
 * way a reader's new TypeScript project compiles the block, with each published subpath resolved
 * to the source entry point the bundler compiles into that subpath's published types. A program
 * over the source takes seconds to check, so these cases state their own budget.
 */
const SOURCE_PATHS: Record<string, string> = Object.fromEntries(
  Object.keys(SUBPATHS).map((specifier) => [
    specifier,
    join(root, "src", specifier.slice("@cosyte/ncpdp".length), "index.ts"),
  ]),
);
const COMPILE_TIMEOUT = 60_000;

/** The hand-written pages: every `.md` file at the top of `docs-content/`, not the generated `api/`. */
const HAND_WRITTEN = readdirSync(join(root, "docs-content"))
  .filter((name) => name.endsWith(".md"))
  .sort()
  .map((name) => join(root, "docs-content", name));

/**
 * Under mutation, StrykerJS runs several test processes in one sandbox, and each removes its
 * snippet directory when its run ends. Sharing the default directory let one process delete the
 * modules another was about to import, which failed samples at random and counted the mutant in
 * play as caught. So each process writes to its own.
 */
const SNIPPET_TMP: string | undefined = UNDER_MUTATION
  ? join(root, `.cosyte-doc-snippets-${String(process.pid)}`)
  : undefined;

/**
 * `every` runs each TypeScript and JavaScript sample whether or not it is tagged `runnable`, and
 * lists a `no-run` sample as skipped with its reason. It reaches the runner as a variable rather
 * than a literal so the line compiles against a `@cosyte/vitest-config` that predates the option;
 * such a runner ignores it and runs the `runnable` blocks, which is every sample here that can run,
 * as the test below holds.
 */
const suiteOptions = {
  files: HAND_WRITTEN,
  every: true,
  resolve: (specifier: string) => SUBPATHS[specifier],
  ...(SNIPPET_TMP === undefined ? {} : { tmpDir: SNIPPET_TMP }),
};
// The shared snippet suite declares its own `describe`, so it is held off Windows here (see above).
if (!ON_WINDOWS) docSnippetSuite(suiteOptions);

/** The fence languages that make a block a code sample. */
const SAMPLE_LANGS = new Set(["ts", "typescript", "tsx", "js", "javascript", "mjs"]);

/** The fence languages a TypeScript compiler checks. */
const TYPESCRIPT_LANGS = new Set(["ts", "typescript", "tsx"]);

/** Every code sample on the hand-written pages, with the page it is on. */
const SAMPLES = HAND_WRITTEN.flatMap((path) =>
  fences(readFileSync(path, "utf8"))
    .filter((fence) => SAMPLE_LANGS.has(fence.lang))
    .map((fence) => ({ page: basename(path), fence })),
);

/**
 * Whether a sample runs under today's released runner (tagged `runnable`) or names in its fence
 * why it cannot (`no-run <reason>`); exactly one of the two.
 */
function accountedFor(tags: readonly string[]): boolean {
  const noRun = tags.indexOf("no-run");
  if (tags.includes("runnable")) return noRun === -1;
  return (
    noRun !== -1 &&
    tags
      .slice(noRun + 1)
      .join(" ")
      .trim() !== ""
  );
}

describe("every sample on a hand-written page", () => {
  it("runs, or names in its fence why it cannot", () => {
    expect(SAMPLES.length).toBeGreaterThan(20);
    const unaccounted = SAMPLES.filter(({ fence }) => !accountedFor(fence.tags)).map(
      ({ page, fence }) => `${page}: ${fence.lang} ${fence.tags.join(" ")}`,
    );
    expect(unaccounted).toEqual([]);
  });

  // SEEDED: the three shapes a sample can be left in.
  it("refuses a sample that neither runs nor names a reason", () => {
    expect(accountedFor(["runnable"])).toBe(true);
    expect(accountedFor(["runnable", "throws"])).toBe(true);
    expect(accountedFor(["no-run", "needs", "a", "socket"])).toBe(true);
    expect(accountedFor([])).toBe(false);
    expect(accountedFor(["no-run"])).toBe(false);
    expect(accountedFor(["runnable", "no-run", "why"])).toBe(false);
  });

  it(
    "compiles every TypeScript sample against the package's types",
    () => {
      const typescript = SAMPLES.filter(
        ({ fence }) => TYPESCRIPT_LANGS.has(fence.lang) && !fence.tags.includes("no-run"),
      );
      const errors = compileEachErrors(
        root,
        SOURCE_PATHS,
        typescript.map(({ fence }) => fence.body),
      );
      const findings = typescript.flatMap(({ page }, i) =>
        (errors[i] ?? []).map((error) => `${page}: ${error}`),
      );
      expect(findings).toEqual([]);
    },
    COMPILE_TIMEOUT,
  );
});

/**
 * THE STRUCTURAL GATE OVER THE SAME BUNDLE.
 *
 * `docs-content/` is what `pnpm pack:docs` (`cosyte-process pack-docs`) tars into `docs-content.tar.gz` for
 * the documentation site, so it is a PUBLISHED surface and what it omits, a consumer does not
 * learn. The suite above proves every runnable example still agrees with the code. It says nothing
 * about the bundle's SHAPE, and the shape is where this surface rotted: two frontmatter
 * conventions, two spellings for the same link target, a closing section on three pages of twelve,
 * three pages reachable from the sidebar and from no other page, and seven diagnostic codes the
 * package exports that were named on no page at all.
 *
 * A one-time sweep regresses the first time someone writes a page. This repo's own words for that,
 * from the public-surface gate it ran before the shared one: "a documented rule governs whoever
 * reads it; a gate governs everyone". Six rules:
 *
 *  1. ONE FRONTMATTER SHAPE. Every page declares an `id` equal to its own filename stem, a
 *     `title`, a short `sidebar_label` and a one-sentence `description`, and declares NO ordering
 *     position key. `sidebars.json` is the single ordering authority, and it is explicit, so a
 *     `sidebar_position` orders nothing: four pages claiming position `1` was contradictory
 *     metadata a reader could not tell from a bug.
 *  2. THE SIDEBAR AND THE BUNDLE ARE A BIJECTION. Every page appears exactly once in the manifest
 *     and every manifest entry resolves to a page. `cosyte-process pack-docs` checks only that
 *     `intro.md` and `sidebars.json` exist, so before this rule an unlisted page tarred and
 *     shipped unreachable.
 *  3. ONE LINK SPELLING, AND EVERY LINK RESOLVES. The convention is DERIVED from the bundle
 *     (the spelling the majority of resolving cross-page links use) rather than declared, so the
 *     rule reports what "the convention the other links use" actually is. A link that departs
 *     from it is named with its source page, and so is a relative target that resolves to no page.
 *  4. EVERY PAGE IS REACHED FROM ANOTHER PAGE. The entry page is exempt and is itself derived
 *     from the manifest rather than named here. Everything else must be linked from at least one
 *     other page, so no page is reachable from the sidebar alone.
 *  5. EVERY PAGE OFFERS AN ONWARD LINK AT ITS END. The page's last `##` section must carry at
 *     least one link to another page of the bundle, so a reader who reaches the bottom is never
 *     left there.
 *  6. THE DIAGNOSTIC CODE SET IS DERIVED, AND THE COVERAGE REDS IN BOTH DIRECTIONS. The codes come
 *     from the package's own exported registries at run time, discovered by shape (every
 *     `*_CODES` export of the package root whose values are all strings) rather than copied into a
 *     list here. A copied list satisfies nothing: it agrees with itself forever. A code the
 *     package exports and no page names fails, and so does a code a page names that the package
 *     does not export, which is what catches a retirement.
 *
 * EVERY RULE CARRIES A SEEDED COUNTEREXAMPLE, for the reason `conformance-statement.test.ts` gives
 * at length: a checker whose matcher has quietly stopped seeing its subject passes forever, and a
 * green run over a subject it cannot see is worth nothing.
 *
 * WHAT THIS DELIBERATELY CANNOT SEE, said rather than claimed away:
 *
 *  - **The reverse coverage direction is keyed on the code PREFIXES the package ships**
 *    (`NCPDP_SCRIPT`, `NCPDP_TELECOM`, derived from the registries, not written here). A code
 *    with no such prefix is invisible to it: `EMPTY_INPUT` is shared between the two standards and
 *    is the one shipped code in that position, so were it retired while a page still named it,
 *    this rule would not say so. Widening the scan to every SCREAMING_SNAKE token was measured and
 *    refused: the pages legitimately name exported constants (`SCRIPT_WARNING_MESSAGES`,
 *    `KNOWN_SCRIPT_VERSIONS`, `SEGMENT_CODE_RANGES`) that are not diagnostic codes at all.
 *  - **"Named on a page" is a token match, not a claim that the page explains the code.** A page
 *    that lists a code and says nothing useful about it passes. The rule closes the surface; it
 *    does not grade the prose.
 *  - **The onward-link rule keys on the LAST `##` SECTION**, so a page could satisfy it with a
 *    link buried in a closing section about something else. It bounds "a reader reaching the end
 *    has somewhere to go", not the quality of the destination.
 *  - **Only `.md` pages are the bundle.** `sidebars.json` is the manifest, not a page, and a
 *    non-markdown asset added under `docs-content/` is outside every rule here.
 */

/** Where the bundle lives. The same directory the snippet suite above reads. */
const DOCS_DIR = join(root, "docs-content");

/** The sidebar manifest, which is the single ordering authority for the bundle. */
const SIDEBAR_FILE = "sidebars.json";

/** The frontmatter keys every page of the bundle must declare. */
const REQUIRED_FRONTMATTER = ["id", "title", "sidebar_label", "description"] as const;

/**
 * A sidebar label is a tree entry, not a heading: it has to fit beside its siblings. The bound is
 * this repo's own longest existing label plus room, not a style rule imported from anywhere.
 */
const SIDEBAR_LABEL_MAX = 40;

/** A page description is one sentence for a search result, not a paragraph: the docs-content standard's 160. */
const DESCRIPTION_MAX = 160;

/** A sentence break inside a description: a terminator followed by more prose. */
const SENTENCE_BREAK = /[.!?]\s+\S/;

/** An ordering key. Keyed on the word rather than the exact spelling, so a rename is caught too. */
const ORDERING_KEY = /position/i;

/** One page of the bundle. */
interface Page {
  /** The filename stem, which is what a link target and a sidebar entry name. */
  readonly stem: string;
  /** The file name, used in every finding so a failure names the file. */
  readonly file: string;
  /** The parsed frontmatter block, keys in declaration order. */
  readonly frontmatter: ReadonlyMap<string, string>;
  /** Everything after the frontmatter block. */
  readonly body: string;
}

/** A cross-page link, as read off the page that carries it. */
interface Link {
  /** The page the link was read from. */
  readonly from: string;
  /** The target exactly as written, anchor included. */
  readonly target: string;
  /** The filename stem the target names. */
  readonly stem: string;
  /** Whether the target carries the `.md` extension. */
  readonly spelling: "extensionless" | "with-extension";
}

/**
 * Parse a page's frontmatter block into an ordered map. Deliberately a line reader rather than a
 * YAML parser: the block is flat `key: value` pairs by construction, and rule 1 is about which
 * keys are declared, so a parser that silently accepted a nested block would hide the thing being
 * checked.
 */
function parseFrontmatter(text: string): { frontmatter: Map<string, string>; body: string } {
  const frontmatter = new Map<string, string>();
  const lines = text.split("\n");
  if (lines[0]?.trim() !== "---") return { frontmatter, body: text };
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === "---") {
      end = i;
      break;
    }
  }
  if (end === -1) return { frontmatter, body: text };
  for (const line of lines.slice(1, end)) {
    const match = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (match === null) continue;
    const key = match[1] ?? "";
    const raw = (match[2] ?? "").trim();
    const unquoted = /^"(.*)"$/.exec(raw) ?? /^'(.*)'$/.exec(raw);
    frontmatter.set(key, unquoted?.[1] ?? raw);
  }
  return { frontmatter, body: lines.slice(end + 1).join("\n") };
}

/** Read every markdown page of the bundle off disk. */
function readPages(): Page[] {
  const pages: Page[] = [];
  for (const file of readdirSync(DOCS_DIR).sort()) {
    if (!file.endsWith(".md")) continue;
    const text = readFileSync(join(DOCS_DIR, file), "utf8");
    const { frontmatter, body } = parseFrontmatter(text);
    pages.push({ stem: basename(file, ".md"), file, frontmatter, body });
  }
  return pages;
}

/**
 * Every doc id in a Docusaurus sidebar definition, in tree order.
 *
 * A doc id is a bare string AT AN ARRAY POSITION. An object's scalar properties are not doc ids,
 * and the distinction is load-bearing rather than pedantic: a category carries `"type": "category"`
 * and `"label": "Installation"`, and a walker that collects every string in the tree reads both as
 * pages. `conformance-statement.test.ts` has the permissive shape and never notices, because it
 * only ever asks whether one id is present; a BIJECTION rule asks the opposite question too, so it
 * sees every one of those strings as a dangling entry. Recurse into containers, take strings only
 * where a page can appear.
 */
function sidebarDocIds(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((v: unknown) => (typeof v === "string" ? [v] : sidebarDocIds(v)));
  }
  if (typeof value === "object" && value !== null) {
    return Object.values(value as Record<string, unknown>).flatMap((v) =>
      typeof v === "string" ? [] : sidebarDocIds(v),
    );
  }
  return [];
}

/**
 * Every relative cross-page link on a page. Absolute URLs (the bundle links out to
 * `KNOWN-LIMITATIONS.md` on GitHub that way, deliberately) and anchor-only links are not
 * cross-page links and are not this rule's business.
 */
function pageLinks(page: Page): Link[] {
  const links: Link[] = [];
  for (const match of page.body.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const target = match[1] ?? "";
    if (target.startsWith("#")) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    if (target.startsWith(REFERENCE_PREFIX)) continue;
    const path = target.split("#")[0] ?? "";
    if (path === "") continue;
    const withExtension = path.endsWith(".md");
    links.push({
      from: page.file,
      target,
      stem: basename(path, ".md"),
      spelling: withExtension ? "with-extension" : "extensionless",
    });
  }
  return links;
}

/** Where a link into the generated API reference starts. */
const REFERENCE_PREFIX = "./api/";

/**
 * A link into the generated reference: `./api/`, then any folders, then a page ending in `.md`,
 * then an optional anchor. A folder may not be `.` or `..`, so a target cannot climb out of the
 * reference and back into the bundle under a second spelling.
 */
const REFERENCE_LINK = /^\.\/api\/((?:(?!\.\.?\/)[^/#]+\/)*[^/#]+\.md)(?:#(.+))?$/;

/** Every link on a page into the generated API reference, as written, with its link text. */
function referenceLinks(page: Page): { from: string; text: string; target: string }[] {
  return [...page.body.matchAll(/\[([^\]]*)\]\(([^)\s]+)\)/g)]
    .map((match) => ({ from: page.file, text: match[1] ?? "", target: match[2] ?? "" }))
    .filter((link) => link.target.startsWith(REFERENCE_PREFIX));
}

/**
 * The export a reference heading documents: the generator escapes `_` and writes `()` after a
 * function's name, and neither is part of the name a page writes.
 */
function headingName(heading: string): string {
  return heading.replace(/\\/g, "").replace(/\(\)$/, "");
}

/**
 * The anchor the docs site gives a heading, as github-slugger computes it for the text written:
 * lower-cased, every character that is not a letter, a digit, `_`, a space or a hyphen dropped
 * (code ticks, escapes and parentheses included), and each space turned into a hyphen.
 */
function headingSlug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_ -]/gu, "")
    .replace(/ /g, "-");
}

/**
 * Every anchor a page offers, mapped to its heading's text: one per ATX heading outside fenced
 * code, a repeated slug numbered from `-1` in document order, as the site numbers it.
 */
function anchorsIn(text: string): Map<string, string> {
  const anchors = new Map<string, string>();
  const counts = new Map<string, number>();
  let inFence = false;
  for (const line of text.split("\n")) {
    if (/^(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const heading = /^#{1,6} (.*)/.exec(line);
    if (heading === null) continue;
    const text = (heading[1] ?? "").trim();
    const base = headingSlug(text);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    anchors.set(seen === 0 ? base : `${base}-${String(seen)}`, text);
  }
  return anchors;
}

/** A generated reference page's text, or `undefined` when no such file can be read. */
function readReferencePage(path: string): string | undefined {
  try {
    return readFileSync(join(DOCS_DIR, "api", path), "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Rule 3b: every link into the generated reference names a page that exists and, when it names an
 * anchor, a heading that page has. The shared link check is off, so an export renamed in the source
 * would otherwise break these links with nothing red.
 */
function referenceFindings(
  pages: readonly Page[],
  readReference: (path: string) => string | undefined,
): string[] {
  const findings: string[] = [];
  for (const page of pages) {
    for (const { from, text: linkText, target } of referenceLinks(page)) {
      const shaped = REFERENCE_LINK.exec(target);
      if (shaped === null) {
        findings.push(`${from}: reference link "${target}" is not written as ./api/<page>.md`);
        continue;
      }
      const text = readReference(shaped[1] ?? "");
      if (text === undefined) {
        findings.push(
          `${from}: reference link "${target}" resolves to no page in docs-content/api/`,
        );
        continue;
      }
      const anchor = shaped[2];
      if (anchor === undefined) continue;
      const heading = anchorsIn(text).get(anchor);
      if (heading === undefined) {
        findings.push(`${from}: reference link "${target}" names no heading on that page`);
        continue;
      }
      // A link written as an export's name in code must land on that export, not on a property or
      // an overload that shares its slug (the site numbers those -1, -2, ... in page order).
      const named = /^`([^`]+)`$/.exec(linkText);
      if (named !== null && headingName(heading) !== named[1]) {
        findings.push(
          `${from}: reference link "${target}" for ${linkText} lands on the heading "${heading}"`,
        );
      }
    }
  }
  return findings;
}

/** Rule 3c: a cross-page link that names an anchor names a heading the target page has. */
function anchorFindings(pages: readonly Page[]): string[] {
  const findings: string[] = [];
  const byStem = new Map(pages.map((p) => [p.stem, p]));
  for (const page of pages) {
    const own = anchorsIn(page.body);
    for (const match of page.body.matchAll(/\[[^\]]*\]\((#[^)\s]+)\)/g)) {
      const anchor = (match[1] ?? "").slice(1);
      if (!own.has(anchor)) findings.push(`${page.file}: link "#${anchor}" names no heading on it`);
    }
    for (const link of pageLinks(page)) {
      const anchor = link.target.split("#")[1];
      const target = byStem.get(link.stem);
      if (anchor === undefined || target === undefined) continue;
      if (!anchorsIn(target.body).has(anchor)) {
        findings.push(`${link.from}: link "${link.target}" names no heading on ${target.file}`);
      }
    }
  }
  return findings;
}

/**
 * The link spelling the bundle actually uses, derived rather than declared: the spelling the
 * majority of resolving cross-page links carry. A tie resolves to the extensionless form, which is
 * the spelling a Docusaurus doc id is written in and the one `sidebars.json` and the `id`
 * frontmatter key already use.
 */
function derivedSpelling(links: readonly Link[], stems: ReadonlySet<string>): Link["spelling"] {
  const resolving = links.filter((l) => stems.has(l.stem));
  const bare = resolving.filter((l) => l.spelling === "extensionless").length;
  return bare >= resolving.length - bare ? "extensionless" : "with-extension";
}

/** Rules 1: one frontmatter shape across the bundle, and no ordering key anywhere in it. */
function frontmatterFindings(pages: readonly Page[]): string[] {
  const findings: string[] = [];
  for (const page of pages) {
    for (const key of REQUIRED_FRONTMATTER) {
      if (!page.frontmatter.has(key)) findings.push(`${page.file}: declares no "${key}"`);
    }
    const id = page.frontmatter.get("id");
    if (id !== undefined && id !== page.stem) {
      findings.push(`${page.file}: declares id "${id}", which is not its filename stem`);
    }
    for (const key of page.frontmatter.keys()) {
      if (ORDERING_KEY.test(key)) {
        findings.push(
          `${page.file}: declares the ordering key "${key}", and sidebars.json is the ordering authority`,
        );
      }
    }
    const label = page.frontmatter.get("sidebar_label");
    if (label !== undefined && label.length > SIDEBAR_LABEL_MAX) {
      findings.push(
        `${page.file}: sidebar_label is ${String(label.length)} characters, over ${String(SIDEBAR_LABEL_MAX)}`,
      );
    }
    const description = page.frontmatter.get("description");
    if (description !== undefined) {
      if (description === "") findings.push(`${page.file}: declares an empty "description"`);
      else if (description.length > DESCRIPTION_MAX) {
        findings.push(
          `${page.file}: description is ${String(description.length)} characters, over ${String(DESCRIPTION_MAX)}`,
        );
      } else if (SENTENCE_BREAK.test(description)) {
        findings.push(`${page.file}: description carries more than one sentence`);
      }
    }
  }
  return findings;
}

/** Rule 2: the bundle and the sidebar manifest are a bijection. */
function sidebarFindings(pages: readonly Page[], docIds: readonly string[]): string[] {
  const findings: string[] = [];
  const stems = new Set(pages.map((p) => p.stem));
  for (const page of pages) {
    const count = docIds.filter((id) => id === page.stem).length;
    if (count === 0) {
      findings.push(
        `${page.file}: is in the bundle and in no ${SIDEBAR_FILE} entry, so it tars into the release artifact unreachable`,
      );
    } else if (count > 1) {
      findings.push(`${page.file}: appears ${String(count)} times in ${SIDEBAR_FILE}, not once`);
    }
  }
  for (const id of new Set(docIds)) {
    if (!stems.has(id)) {
      findings.push(`${SIDEBAR_FILE}: entry "${id}" resolves to no page of the bundle`);
    }
  }
  return findings;
}

/** Rule 3: one spelling for every cross-page link, and every one of them resolves. */
function linkFindings(pages: readonly Page[]): string[] {
  const findings: string[] = [];
  const stems = new Set(pages.map((p) => p.stem));
  const links = pages.flatMap((p) => pageLinks(p));
  const convention = derivedSpelling(links, stems);
  for (const link of links) {
    if (!stems.has(link.stem)) {
      findings.push(
        `${link.from}: relative link "${link.target}" resolves to no page of the bundle`,
      );
      continue;
    }
    if (link.spelling !== convention) {
      findings.push(
        `${link.from}: relative link "${link.target}" is spelled ${link.spelling} where the bundle's convention is ${convention}`,
      );
    }
  }
  return findings;
}

/** Rule 4: no page is reachable from the sidebar alone. */
function inboundFindings(pages: readonly Page[], entry: string): string[] {
  const findings: string[] = [];
  const stems = new Set(pages.map((p) => p.stem));
  for (const page of pages) {
    if (page.stem === entry) continue;
    const inbound = pages.filter(
      (other) =>
        other.stem !== page.stem && pageLinks(other).some((link) => link.stem === page.stem),
    );
    if (inbound.length === 0) {
      findings.push(
        `${page.file}: no other page of the bundle links to it, so it is reachable from the sidebar alone`,
      );
    }
  }
  if (!stems.has(entry)) findings.push(`the entry page "${entry}" is not a page of the bundle`);
  return findings;
}

/**
 * The two quality pages, whose last section, `## Current numbers`, belongs to the release workflow
 * and holds only its placeholder sentence in the repository (see the rule further down), so it
 * cannot carry an onward link. The docs-content standard places both pages last in the sidebar.
 */
const QUALITY_PAGES: ReadonlySet<string> = new Set(["testing-and-quality", "performance"]);

/** Rule 5: the end of every page offers somewhere to go next, the two quality pages excepted. */
function onwardFindings(pages: readonly Page[]): string[] {
  const findings: string[] = [];
  const stems = new Set(pages.map((p) => p.stem));
  for (const page of pages) {
    if (QUALITY_PAGES.has(page.stem)) continue;
    const headings = [...page.body.matchAll(/^## .*$/gm)];
    const last = headings.at(-1);
    const tail = last?.index === undefined ? page.body : page.body.slice(last.index);
    const onward = pageLinks({ ...page, body: tail }).filter(
      (link) => stems.has(link.stem) && link.stem !== page.stem,
    );
    if (onward.length === 0) {
      findings.push(
        `${page.file}: its last section offers no onward link to another page of the bundle`,
      );
    }
  }
  return findings;
}

/**
 * The diagnostic codes the package exports, discovered by SHAPE rather than by name: every
 * `*_CODES` export of the package root whose values are all strings. A registry added to the
 * package arrives here without anyone editing this file, which is the whole point; a list copied
 * into this file would agree with itself forever.
 */
function exportedCodes(namespace: Record<string, unknown>): {
  registries: string[];
  codes: Set<string>;
} {
  const registries: string[] = [];
  const codes = new Set<string>();
  for (const [name, value] of Object.entries(namespace)) {
    if (!name.endsWith("_CODES")) continue;
    if (typeof value !== "object" || value === null) continue;
    const entries = Object.values(value as Record<string, unknown>);
    if (entries.length === 0 || !entries.every((v) => typeof v === "string")) continue;
    registries.push(name);
    for (const code of entries) codes.add(code);
  }
  return { registries: registries.sort(), codes };
}

/**
 * The token shapes the reverse direction can see, derived from the shipped codes themselves. A
 * code of three or more underscore-separated segments contributes its first two as a prefix, which
 * on this package yields `NCPDP_PROFILE`, `NCPDP_SCRIPT` and `NCPDP_TELECOM`. A shorter code contributes nothing:
 * see the residual stated at the top of this block.
 */
function codePrefixes(codes: ReadonlySet<string>): string[] {
  const prefixes = new Set<string>();
  for (const code of codes) {
    const segments = code.split("_");
    if (segments.length >= 3) prefixes.add(segments.slice(0, 2).join("_"));
  }
  return [...prefixes].sort();
}

/** Rule 6: the bundle names every shipped diagnostic code, and names no code that is not shipped. */
function codeFindings(pages: readonly Page[], codes: ReadonlySet<string>): string[] {
  const findings: string[] = [];
  for (const code of [...codes].sort()) {
    const named = pages.some((p) => new RegExp(`\\b${code}\\b`).test(p.body));
    if (!named) {
      findings.push(
        `${code}: the package exports it and no page of the bundle names it, so a consumer cannot look it up`,
      );
    }
  }
  const prefixes = codePrefixes(codes);
  if (prefixes.length === 0) return findings;
  const shaped = new RegExp(`\\b(?:${prefixes.join("|")})_[A-Z0-9_]+\\b`, "g");
  for (const page of pages) {
    for (const token of new Set(page.body.match(shaped) ?? [])) {
      if (codes.has(token)) continue;
      findings.push(
        `${page.file}: names ${token}, which the package does not export, so the page outlived the code`,
      );
    }
  }
  return findings;
}

const PAGES = readPages();
const SIDEBAR = JSON.parse(readFileSync(join(DOCS_DIR, SIDEBAR_FILE), "utf8")) as unknown;
const DOC_IDS = sidebarDocIds(SIDEBAR);
/** The entry page, derived from the manifest rather than named: the first doc id in tree order. */
const ENTRY = DOC_IDS[0] ?? "";
const { registries: REGISTRIES, codes: CODES } = exportedCodes(packageRoot);

/** A page built for a seeded counterexample, so a rule is proved against a violator it can see. */
function seededPage(stem: string, frontmatter: Record<string, string>, body: string): Page {
  return {
    stem,
    file: `${stem}.md`,
    frontmatter: new Map(Object.entries(frontmatter)),
    body,
  };
}

/** The frontmatter a well-formed page of this bundle carries, for seeding around. */
const WELL_FORMED: Record<string, string> = {
  id: "seeded",
  title: "Seeded",
  sidebar_label: "Seeded",
  description: "A page built for a counterexample.",
};

describe("the docs gate can still see its subject", () => {
  it("reads every markdown page of the bundle off disk", () => {
    expect(PAGES.length).toBeGreaterThan(1);
    expect(PAGES.map((p) => p.stem)).toContain(ENTRY);
    expect(PAGES.every((p) => p.frontmatter.size > 0)).toBe(true);
  });

  it("derives the diagnostic code set from the package's exported registries", () => {
    expect(REGISTRIES).toEqual([
      "PROFILE_ERROR_CODES",
      "SCRIPT_BUILD_CODES",
      "SCRIPT_FATAL_CODES",
      "SCRIPT_WARNING_CODES",
      "TELECOM_BUILD_CODES",
      "TELECOM_FATAL_CODES",
      "TELECOM_WARNING_CODES",
    ]);
    expect(CODES.size).toBeGreaterThan(0);
    for (const registry of REGISTRIES) {
      const values = Object.values(
        (packageRoot as unknown as Record<string, Record<string, string>>)[registry] ?? {},
      );
      expect(values.length).toBeGreaterThan(0);
      for (const code of values) expect(CODES.has(code)).toBe(true);
    }
  });

  it("derives the reverse-scan prefixes from the shipped codes rather than a list", () => {
    expect(codePrefixes(CODES)).toEqual(["NCPDP_PROFILE", "NCPDP_SCRIPT", "NCPDP_TELECOM"]);
  });

  it("derives the entry page and the link spelling from the bundle", () => {
    expect(ENTRY).toBe("intro");
    expect(
      derivedSpelling(
        PAGES.flatMap((p) => pageLinks(p)),
        new Set(PAGES.map((p) => p.stem)),
      ),
    ).toBe("with-extension");
  });

  it("reads doc ids out of the sidebar without reading its category labels as pages", () => {
    expect([...DOC_IDS].sort()).toEqual(PAGES.map((p) => p.stem).sort());
    expect(
      sidebarDocIds({
        docs: ["intro", { type: "category", label: "How-to guides", items: ["convert-dates"] }],
      }),
    ).toEqual(["intro", "convert-dates"]);
  });

  it("reads a frontmatter block without reading past it", () => {
    const parsed = parseFrontmatter(
      '---\nid: x\ntitle: "A: B"\n---\n\n# Heading\n\nid: not-here\n',
    );
    expect([...parsed.frontmatter]).toEqual([
      ["id", "x"],
      ["title", "A: B"],
    ]);
    expect(parsed.body).toContain("# Heading");
  });

  it("reads cross-page links and ignores the ones that are not cross-page", () => {
    const page = seededPage(
      "seeded",
      WELL_FORMED,
      "[a](./intro) [b](./intro.md) [c](#anchor) [d](https://example.com/x) [e](./api/README.md#x)",
    );
    expect(pageLinks(page).map((l) => `${l.stem}:${l.spelling}`)).toEqual([
      "intro:extensionless",
      "intro:with-extension",
    ]);
  });
});

describe("every page of the bundle declares one frontmatter shape", () => {
  it("declares an id equal to its stem, a title, a label and a description, and no ordering key", () => {
    expect(frontmatterFindings(PAGES)).toEqual([]);
  });

  // SEEDED: each required key removed on its own.
  it("catches a page missing any required key, naming the file and the key", () => {
    for (const key of REQUIRED_FRONTMATTER) {
      const without = { ...WELL_FORMED };
      delete without[key];
      expect(frontmatterFindings([seededPage("seeded", without, "")])).toContain(
        `seeded.md: declares no "${key}"`,
      );
    }
  });

  // SEEDED: an id that is not the filename stem, which breaks every link to the page.
  it("catches an id that is not the filename stem", () => {
    expect(
      frontmatterFindings([seededPage("seeded", { ...WELL_FORMED, id: "elsewhere" }, "")]),
    ).toContain('seeded.md: declares id "elsewhere", which is not its filename stem');
  });

  // SEEDED: the ordering key coming back. Four pages claiming position `1` is the state the
  // bundle shipped in, and with an explicit sidebars.json the key orders nothing at all.
  it("catches a reintroduced ordering position key, under any spelling", () => {
    expect(
      frontmatterFindings([seededPage("seeded", { ...WELL_FORMED, sidebar_position: "1" }, "")]),
    ).toContain(
      'seeded.md: declares the ordering key "sidebar_position", and sidebars.json is the ordering authority',
    );
    expect(
      frontmatterFindings([seededPage("seeded", { ...WELL_FORMED, position: "1" }, "")]).join(" "),
    ).toContain('declares the ordering key "position"');
  });

  // SEEDED: a label too long for a tree entry, and a description that is a paragraph.
  it("catches a long sidebar label and a multi-sentence description", () => {
    expect(
      frontmatterFindings([
        seededPage("seeded", { ...WELL_FORMED, sidebar_label: "x".repeat(41) }, ""),
      ]).join(" "),
    ).toContain("sidebar_label is 41 characters");
    expect(
      frontmatterFindings([
        seededPage("seeded", { ...WELL_FORMED, description: "One thing. And another." }, ""),
      ]),
    ).toContain("seeded.md: description carries more than one sentence");
  });
});

describe("the bundle and the sidebar manifest are a bijection", () => {
  it("lists every page exactly once, and every entry resolves", () => {
    expect(sidebarFindings(PAGES, DOC_IDS)).toEqual([]);
  });

  // SEEDED: the failure that ships a page nobody can reach. Nothing in
  // `cosyte-process pack-docs` would have noticed: it checks that intro.md and sidebars.json exist.
  it("catches a page with no sidebar entry, naming the orphan", () => {
    expect(
      sidebarFindings(
        PAGES,
        DOC_IDS.filter((id) => id !== "convert-dates"),
      ).join(" "),
    ).toContain("convert-dates.md: is in the bundle and in no sidebars.json entry");
  });

  // SEEDED: a manifest entry pointing at a page that is not there.
  it("catches a dangling sidebar entry, naming the entry", () => {
    expect(sidebarFindings(PAGES, [...DOC_IDS, "never-written"])).toContain(
      'sidebars.json: entry "never-written" resolves to no page of the bundle',
    );
  });

  // SEEDED: the same page listed twice, which renders it twice in the tree.
  it("catches a page listed more than once", () => {
    expect(sidebarFindings(PAGES, [...DOC_IDS, "convert-dates"])).toContain(
      "convert-dates.md: appears 2 times in sidebars.json, not once",
    );
  });
});

describe("cross-page links use one spelling and all resolve", () => {
  it("spells every cross-page link the same way, and resolves every one", () => {
    expect(linkFindings(PAGES)).toEqual([]);
  });

  // SEEDED: the second spelling, which is the state the bundle once shipped in: `./conformance` and
  // `./conformance.md` both named the same page, on different pages.
  it("catches a target spelled against the convention, naming the page and the target", () => {
    const seeded = [...PAGES, seededPage("seeded", WELL_FORMED, "See [it](./conformance).")];
    expect(linkFindings(seeded)).toContain(
      'seeded.md: relative link "./conformance" is spelled extensionless where the bundle\'s convention is with-extension',
    );
  });

  // SEEDED: a relative link to a page that is not in the bundle.
  it("catches a relative link that resolves to nothing, naming the page and the target", () => {
    const seeded = [...PAGES, seededPage("seeded", WELL_FORMED, "See [it](./not-a-page).")];
    expect(linkFindings(seeded)).toContain(
      'seeded.md: relative link "./not-a-page" resolves to no page of the bundle',
    );
  });

  // SEEDED: the convention is DERIVED, so a bundle that genuinely uses the other spelling
  // everywhere is consistent rather than wrong. This is what stops the rule being a style
  // preference dressed up as a gate.
  it("follows the bundle when the bundle uses the other spelling throughout", () => {
    const both = [
      seededPage("a", WELL_FORMED, "[to b](./b.md)"),
      seededPage("b", WELL_FORMED, "[to a](./a.md)"),
    ];
    expect(linkFindings(both)).toEqual([]);
  });
});

describe("anchors and links into the generated reference resolve", () => {
  it("resolves every link into docs-content/api/, page and anchor", () => {
    expect(PAGES.some((p) => referenceLinks(p).length > 0)).toBe(true);
    expect(referenceFindings(PAGES, readReferencePage)).toEqual([]);
  });

  it("resolves every anchor on a link between pages", () => {
    expect(anchorFindings(PAGES)).toEqual([]);
  });

  it("slugs a heading the way the docs site does", () => {
    expect(headingSlug("parseTelecom()")).toBe("parsetelecom");
    expect(headingSlug("DUR\\_REASON\\_MEANINGS")).toBe("dur_reason_meanings");
    expect(headingSlug("Known limitations and non-goals")).toBe("known-limitations-and-non-goals");
    expect([...anchorsIn("## A\n```\n## B\n```\n### A\n").keys()]).toEqual(["a", "a-1"]);
  });

  // SEEDED: the four ways a reference link breaks.
  it("catches a missing page, a missing heading, a climbing path, and the wrong export", () => {
    const read = (path: string): string | undefined =>
      path === "mod.md"
        ? "# mod\n\n### Thing\n\n#### thing?\n\n### parseThing()\n\n### thing()\n\n### MAX\\_SIZE\n"
        : undefined;
    const page = seededPage(
      "seeded",
      WELL_FORMED,
      [
        "[`parseThing`](./api/mod.md#parsething)",
        "[`thing`](./api/mod.md#thing-2)",
        "[`MAX_SIZE`](./api/mod.md#max_size)",
        "[b](./api/gone.md)",
        "[c](./api/mod.md#renamed)",
        "[d](./api/../intro.md)",
        "[`thing`](./api/mod.md#thing-1)",
      ].join(" "),
    );
    expect(referenceFindings([page], read)).toEqual([
      'seeded.md: reference link "./api/gone.md" resolves to no page in docs-content/api/',
      'seeded.md: reference link "./api/mod.md#renamed" names no heading on that page',
      'seeded.md: reference link "./api/../intro.md" is not written as ./api/<page>.md',
      'seeded.md: reference link "./api/mod.md#thing-1" for `thing` lands on the heading "thing?"',
    ]);
  });

  // SEEDED: an anchor on a link between pages, and on the page itself, that names no heading.
  it("catches an anchor that names no heading", () => {
    const seeded = [
      seededPage("a", WELL_FORMED, "## Here\n\n[to b](./b.md#gone) [self](#nowhere) [ok](#here)"),
      seededPage("b", WELL_FORMED, "## There\n\n[to a](./a.md#here)"),
    ];
    expect(anchorFindings(seeded)).toEqual([
      'a.md: link "#nowhere" names no heading on it',
      'a.md: link "./b.md#gone" names no heading on b.md',
    ]);
  });
});

/**
 * The two quality pages' "## Current numbers" section belongs to the release workflow, which fills
 * it in the published bundle with numbers measured on `main`. In the repository it holds one
 * sentence saying so, and nothing else, so no hand-typed number can sit there.
 */
const CURRENT_NUMBERS_PLACEHOLDER =
  "The numbers for this section are measured on `main` at each release and filled in when the release\nis built. They are never typed by hand.";

/** The text of a page's `## Current numbers` section, or `undefined` when it has none. */
function currentNumbers(page: Page): string | undefined {
  const start = page.body.indexOf("\n## Current numbers\n");
  if (start === -1) return undefined;
  const rest = page.body.slice(start + "\n## Current numbers\n".length);
  const next = rest.search(/^## /m);
  return (next === -1 ? rest : rest.slice(0, next)).trim();
}

describe("the quality pages' numbers are generated, never typed", () => {
  it("holds only the placeholder sentence under Current numbers on both pages", () => {
    for (const stem of ["testing-and-quality", "performance"]) {
      const page = PAGES.find((p) => p.stem === stem);
      expect(page, stem).toBeDefined();
      if (page !== undefined) expect(currentNumbers(page), stem).toBe(CURRENT_NUMBERS_PLACEHOLDER);
    }
  });

  // SEEDED: a typed number under the heading, and a page with no such section.
  it("catches a typed number and a missing section", () => {
    const typed = seededPage(
      "typed",
      WELL_FORMED,
      `Intro.\n\n## Current numbers\n\n${CURRENT_NUMBERS_PLACEHOLDER}\n\nCoverage: 100%.\n`,
    );
    expect(currentNumbers(typed)).toBe(`${CURRENT_NUMBERS_PLACEHOLDER}\n\nCoverage: 100%.`);
    expect(currentNumbers(seededPage("none", WELL_FORMED, "## Other\n"))).toBeUndefined();
  });
});

describe("no page of the bundle is reachable from the sidebar alone", () => {
  it("links every page from at least one other page", () => {
    expect(inboundFindings(PAGES, ENTRY)).toEqual([]);
  });

  // SEEDED: the three pages that shipped reachable only from the sidebar.
  it("catches a page nothing links to, naming it", () => {
    const seeded = [...PAGES, seededPage("unreached", WELL_FORMED, "[out](./intro)")];
    expect(inboundFindings(seeded, ENTRY)).toContain(
      "unreached.md: no other page of the bundle links to it, so it is reachable from the sidebar alone",
    );
  });

  // SEEDED: a page linking only to itself is not linked from another page.
  it("does not count a page's own link to itself as an inbound link", () => {
    const seeded = [seededPage("alone", WELL_FORMED, "[me](./alone)"), ...PAGES];
    expect(inboundFindings(seeded, ENTRY).join(" ")).toContain("alone.md: no other page");
  });
});

describe("the end of every page offers somewhere to go next", () => {
  it("closes every page with a link to another page of the bundle", () => {
    expect(onwardFindings(PAGES)).toEqual([]);
  });

  // SEEDED: the shape nine of the twelve pages shipped in, closing on a section with no way out.
  it("catches a page whose last section offers no onward link", () => {
    const seeded = seededPage(
      "seeded",
      WELL_FORMED,
      "[early](./intro)\n\n## The last word\n\nNothing further.\n",
    );
    expect(onwardFindings([seeded])).toContain(
      "seeded.md: its last section offers no onward link to another page of the bundle",
    );
  });

  // SEEDED: the exception is the two quality pages by name, not any page that ends without a link.
  it("excepts only the two quality pages", () => {
    const ending = "[early](./intro.md)\n\n## Current numbers\n\nFilled in at release.\n";
    expect(
      onwardFindings([
        seededPage("performance", WELL_FORMED, ending),
        seededPage("benchmarks", WELL_FORMED, ending),
      ]),
    ).toEqual([
      "benchmarks.md: its last section offers no onward link to another page of the bundle",
    ]);
  });

  // SEEDED: an onward link to the page itself is not an onward link.
  it("does not accept a self-link as the onward link", () => {
    const seeded = seededPage("seeded", WELL_FORMED, "## Next\n\n[itself](./seeded)\n");
    expect(onwardFindings([seeded]).join(" ")).toContain("offers no onward link");
  });
});

describe("the bundle names every diagnostic code the package exports", () => {
  it("names every shipped code on at least one page", () => {
    expect(codeFindings(PAGES, CODES)).toEqual([]);
  });

  it("names every shipped code on the diagnostic codes reference page", () => {
    const reference = PAGES.filter((p) => p.stem === "diagnostic-codes");
    expect(reference).toHaveLength(1);
    expect(codeFindings(reference, CODES)).toEqual([]);
  });

  // SEEDED: a code the package exports that no page names. This is the state seven codes shipped
  // in, and two of them carried the fail-safe precedence rule that a denial is never masked by a
  // co-present approval, which is exactly the class of fact this library exists to make visible.
  it("catches a shipped code the bundle never names, naming the code", () => {
    expect(codeFindings(PAGES, new Set([...CODES, "NCPDP_SCRIPT_NEVER_WRITTEN_DOWN"]))).toContain(
      "NCPDP_SCRIPT_NEVER_WRITTEN_DOWN: the package exports it and no page of the bundle names it, so a consumer cannot look it up",
    );
  });

  // SEEDED: the other direction. A code retired from the registries while a page still names it
  // leaves the reader looking up something that can no longer be raised.
  it("catches a page naming a code the package does not export, naming both", () => {
    const seeded = [
      ...PAGES,
      seededPage("seeded", WELL_FORMED, "Raises `NCPDP_TELECOM_RETIRED_LAST_RELEASE`."),
    ];
    expect(codeFindings(seeded, CODES)).toContain(
      "seeded.md: names NCPDP_TELECOM_RETIRED_LAST_RELEASE, which the package does not export, so the page outlived the code",
    );
  });

  // SEEDED: the forward rule keys on the WHOLE code. A page naming a prefix of one has not
  // named it, which is what stops a partial mention from satisfying the coverage rule.
  it("does not count a partial token as naming the code", () => {
    const partial = [seededPage("seeded", WELL_FORMED, "Raises NCPDP_TELECOM_UNKNOWN.")];
    expect(codeFindings(partial, new Set(["NCPDP_TELECOM_UNKNOWN_SEGMENT"])).join(" ")).toContain(
      "NCPDP_TELECOM_UNKNOWN_SEGMENT: the package exports it and no page of the bundle names it",
    );
  });
});

/**
 * The quickstart's FIRST example is the first thing a reader runs from the docs site, so it is held
 * to more than the sweep above: it must be the block the sweep executes, its SCRIPT message must be
 * a byte-for-byte copy of a committed fixture (the page is public, and `test/fixtures` is the corpus
 * `pnpm phi-scan` reads), and a changed value in it must turn this suite red. Temp modules for these
 * runs live in their own directory inside the root, as the harness requires, and are removed when the
 * file is done.
 */
const QUICKSTART = readFileSync(join(DOCS_DIR, "quickstart.md"), "utf8");
const QUICKSTART_FIRST = fences(QUICKSTART)[0];
const QUICKSTART_FIRST_RUNNABLE = extractRunnableSnippets(QUICKSTART)[0];
const FIRST_USE_TMP = join(
  root,
  UNDER_MUTATION
    ? `.cosyte-first-use-snippets-${String(process.pid)}`
    : ".cosyte-first-use-snippets",
);
const FIXTURE_DIR = join(root, "test", "fixtures");
const resolveSubpath = (specifier: string): string | undefined => SUBPATHS[specifier];

afterAll(() => {
  rmSync(FIRST_USE_TMP, { recursive: true, force: true });
});

describe("the quickstart's first example", () => {
  it("AC-NP1: is a runnable TypeScript block, so the snippet sweep executes it", () => {
    expect(QUICKSTART_FIRST?.lang).toBe("ts");
    expect(QUICKSTART_FIRST?.tags).toContain("runnable");
    expect(QUICKSTART_FIRST?.tags).not.toContain("throws");
    expect(QUICKSTART_FIRST_RUNNABLE?.code).toBe(QUICKSTART_FIRST?.body);
  });

  it(
    "AC-NP1: compiles in a new TypeScript project against the package's types",
    () => {
      expect(compileErrors(root, SOURCE_PATHS, QUICKSTART_FIRST?.body ?? "")).toEqual([]);
    },
    COMPILE_TIMEOUT,
  );

  it(
    "AC-NP1: a block that does not compile is reported, so it turns this suite red",
    () => {
      const code = QUICKSTART_FIRST?.body ?? "";
      const guarded = "rx?.patient?.name?.lastName";
      expect(code.split(guarded).length - 1).toBe(1);
      const mutated = code.replace(guarded, "rx.patient?.name?.lastName");
      expect(compileErrors(root, SOURCE_PATHS, mutated)).toEqual([
        expect.stringContaining("TS18048"),
      ]);
    },
    COMPILE_TIMEOUT,
  );

  it("AC-NP1: runs against the built package and every claimed value holds", async () => {
    expect(QUICKSTART_FIRST_RUNNABLE).toBeDefined();
    if (QUICKSTART_FIRST_RUNNABLE === undefined) return;
    await runSnippet(QUICKSTART_FIRST_RUNNABLE, { resolve: resolveSubpath, tmpDir: FIRST_USE_TMP });
  });

  it("AC-NP5: its SCRIPT message is a byte-for-byte copy of a fixture under test/fixtures", () => {
    const literals = messageLiterals(QUICKSTART_FIRST_RUNNABLE?.code ?? "");
    expect(literals).toHaveLength(1);
    expect(fixturesByContent(root, FIXTURE_DIR).get(literals[0] ?? "")).toBeDefined();
  });

  it("AC-NP4: a changed claimed value turns the run red", async () => {
    const code = QUICKSTART_FIRST_RUNNABLE?.code ?? "";
    const claim = 'rx?.patient?.name?.lastName; // => "DOE"';
    expect(code.split(claim).length - 1).toBe(1);
    const mutated = code.replace(claim, 'rx?.patient?.name?.lastName; // => "ROE"');
    await expect(
      runSnippet(mutated, { resolve: resolveSubpath, tmpDir: FIRST_USE_TMP }),
    ).rejects.toThrow();
  });

  it("AC-NP4: a changed input value turns the run red and leaves the fixture corpus", async () => {
    const code = QUICKSTART_FIRST_RUNNABLE?.code ?? "";
    expect(code.split("<LastName>DOE</LastName>").length - 1).toBe(1);
    const mutated = code.replace("<LastName>DOE</LastName>", "<LastName>ROE</LastName>");
    expect(
      fixturesByContent(root, FIXTURE_DIR).get(messageLiterals(mutated)[0] ?? ""),
    ).toBeUndefined();
    await expect(
      runSnippet(mutated, { resolve: resolveSubpath, tmpDir: FIRST_USE_TMP }),
    ).rejects.toThrow();
  });
});
