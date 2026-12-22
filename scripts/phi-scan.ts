#!/usr/bin/env tsx
/**
 * `pnpm phi-scan`: the shared PHI-scan engine from `@cosyte/script-utils`, with this package's
 * NCPDP field detectors below.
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

import { realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  runPhiScan,
  isFictionalPhone,
  type AllowList,
  type PhiDetector,
  type PhiFinding,
  type PhiRule,
  type PhiScanConfig,
} from "@cosyte/script-utils/phi-scan";

/*
 * The NCPDP field detectors the shared PHI-scan engine in `@cosyte/script-utils` runs over every
 * file this repository scans. The engine owns enumeration, the bytes git carries, the refusals,
 * the allow-list grammar, the report, and the cross-cutting floor (dashed SSNs and emails outside
 * an allow-listed domain). These plug-ins own what only this package knows: where a person's data
 * sits in a SCRIPT document and in a Telecom transmission.
 *
 * A finding is a declared place and a rule from the engine's set. It has no field for the value,
 * so nothing a detector matched can reach the report.
 *
 * NCPDP is two unrelated wire formats under one name, and both are covered:
 *   - SCRIPT (ePrescribing) is XML. PHI sits in named leaf elements: `<LastName>`, `<FirstName>`
 *     and `<MiddleName>` (patient and prescriber), `<DateOfBirth><Date>`, address lines,
 *     identifier elements, and phone numbers.
 *   - Telecom (pharmacy claims) is framed by FS (0x1C), GS (0x1D) and RS (0x1E), and keyed by
 *     two-character field ids that are unique across the standard, so a value is routed by its
 *     field id and a mislabeled segment cannot steer it away from its detector.
 *
 * The XML walk here is our own and independent of the package's reader, so one parsing defect
 * cannot blind both the library and the gate that guards its fixtures. The encoded field ids are
 * wire-format identifiers; the category labels are our own words.
 */

/** The category of PHI a location carries, and so the check its value gets. */
type Category = "name" | "dob" | "address" | "phone" | "id";

/**
 * Telecom field ids that carry patient or cardholder data, keyed to their category: Patient
 * First and Last Name (310-CA, 311-CB), Date of Birth (304-C4), Patient Street Address (322-CM),
 * Patient Phone (326-CQ), Patient ID (332-CY), Cardholder ID (302-C2), and Cardholder First and
 * Last Name (312-CC, 313-CD).
 */
const TELECOM_PHI_FIELDS: Readonly<Record<string, Category>> = {
  CA: "name",
  CB: "name",
  C4: "dob",
  CM: "address",
  CQ: "phone",
  CY: "id",
  C2: "id",
  CC: "name",
  CD: "name",
};

/** SCRIPT leaf elements that carry a person name, by lower-cased local name. */
const SCRIPT_NAME_TAGS: Readonly<Record<string, string>> = {
  lastname: "LastName",
  firstname: "FirstName",
  middlename: "MiddleName",
};

/** SCRIPT leaf elements that carry an identifier with a real-looking shape when all digits. */
const SCRIPT_ID_TAGS: Readonly<Record<string, string>> = {
  socialsecurity: "SocialSecurity",
  ssn: "SSN",
  cardholderid: "CardholderID",
  memberid: "MemberID",
  medicaidnumber: "MedicaidNumber",
  medicarenumber: "MedicareNumber",
  patientaccountnumber: "PatientAccountNumber",
};

/** SCRIPT leaf elements that carry a street-address line. */
const SCRIPT_ADDRESS_TAGS: Readonly<Record<string, string>> = {
  addressline1: "AddressLine1",
  addressline2: "AddressLine2",
  addressline: "AddressLine",
};

/** SCRIPT phone elements: `<Number>` counts only inside `<CommunicationNumber>`. */
const SCRIPT_PHONE_TAGS: Readonly<Record<string, string>> = {
  number: "Number",
  phonenumber: "PhoneNumber",
  telephone: "Telephone",
};

/** Degrees, suffixes and prefixes that sit beside a name and identify nobody. */
const NAME_NOISE_TOKENS = new Set<string>([
  "MD",
  "DO",
  "DR",
  "MR",
  "MRS",
  "MS",
  "JR",
  "SR",
  "II",
  "III",
  "IV",
  "RN",
  "NP",
  "PA",
  "PHD",
  "DDS",
  "DMD",
  "ESQ",
  "PROF",
  "FNP",
  "APRN",
]);

/** The name tokens of a value: runs of letters, a lone Latin initial left out. */
function nameTokens(value: string): string[] {
  const out: string[] = [];
  for (const raw of value.split(/[^\p{L}]+/u)) {
    if (raw.length === 0) continue;
    // A single Latin letter is a middle initial. A single CJK ideograph, kana or hangul is a
    // whole name: Chinese and Korean surnames are often one character.
    const isCjk = /[぀-ヿ㐀-鿿가-힯]/u.test(raw);
    if (raw.length < 2 && !isCjk) continue;
    out.push(raw);
  }
  return out;
}

/**
 * Whether a value carries a date signal: a four-digit run, six or more digits, or a month name.
 * Used to fail closed in a date-of-birth field: a value the normalizer cannot read that still
 * looks like a date (`07/07/1977`, `30-NOV-1975`) is flagged, never accepted.
 */
function hasDateSignal(value: string): boolean {
  if (/\d{4}/.test(value)) return true;
  if (value.replace(/\D/g, "").length >= 6) return true;
  return /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(value);
}

/** A date-like value as `CCYYMMDD`, `CCYYMM` or `CCYY`, or `null` when it is not a plausible one. */
function normalizeDob(value: string): string | null {
  const digits = value.replace(/\D/g, "");
  if (digits.length >= 8) {
    const d = digits.slice(0, 8);
    const month = Number(d.slice(4, 6));
    const day = Number(d.slice(6, 8));
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return d;
  }
  if (/^\d{6}$/.test(digits)) {
    const month = Number(digits.slice(4, 6));
    if (month < 1 || month > 12) return null;
    return digits;
  }
  if (/^\d{4}$/.test(digits)) return digits;
  return null;
}

/** The allow-listed dates of birth, normalized the way a value is. */
function allowedDobs(allow: AllowList): Set<string> {
  const out = new Set<string>();
  for (const dob of allow.dobs) {
    out.add(dob);
    const n = normalizeDob(dob);
    if (n !== null) out.add(n);
  }
  return out;
}

/**
 * The rules a value at a location of this category breaks, one entry per finding: a name field
 * yields one for each name token the allow-list does not declare, every other field at most one.
 */
function check(category: Category, value: string, allow: AllowList, dobs: Set<string>): PhiRule[] {
  if (category === "name") {
    return nameTokens(value)
      .map((tok) => tok.toUpperCase())
      .filter((upper) => !NAME_NOISE_TOKENS.has(upper) && !allow.names.has(upper))
      .map((): PhiRule => "name");
  }
  const rule = checkOne(category, value, allow, dobs);
  return rule === undefined ? [] : [rule];
}

/** The one rule a value in a field other than a name breaks, or `undefined` when it is clean. */
function checkOne(
  category: Exclude<Category, "name">,
  value: string,
  allow: AllowList,
  dobs: Set<string>,
): PhiRule | undefined {
  switch (category) {
    case "dob": {
      const dob = normalizeDob(value);
      if (dob === null) return hasDateSignal(value) ? "birth-date" : undefined;
      return dobs.has(dob) ? undefined : "birth-date";
    }
    case "address": {
      const street = value.trim();
      // A street line is a house number and a word (`742 Evergreen Terrace`).
      if (!/^\d+\s+\p{L}/u.test(street)) return undefined;
      return allow.addresses.has(street.toLowerCase()) ? undefined : "address";
    }
    case "phone": {
      // A dialable number has at least ten digits; one outside the fictional block is a hit.
      const digits = value.replace(/\D/g, "");
      return digits.length >= 10 && !isFictionalPhone(value) ? "phone" : undefined;
    }
    case "id": {
      const v = value.trim();
      if (v.length === 0 || allow.ids.has(v.toUpperCase())) return undefined;
      // A bare run of six or more digits reads as a real SSN or member id. Synthetic fixtures use
      // prefixed shapes (SYNTH, FAKE, TEST), which pass.
      return /^\d{6,}$/.test(v) ? "identifier" : undefined;
    }
  }
}

/** A leaf element of an XML document: its tag and its parent's, lower-cased, and its text. */
interface XmlLeaf {
  readonly tag: string;
  readonly parent: string;
  readonly text: string;
}

/**
 * Every leaf element of an XML text, with its parent, namespace prefixes dropped.
 * Comments, processing instructions and declarations are skipped, CDATA is text, and the text
 * before a child element is dropped as mixed content.
 */
function walkXmlLeaves(xml: string): XmlLeaf[] {
  const leaves: XmlLeaf[] = [];
  const stack: { lower: string }[] = [];
  const n = xml.length;
  let i = 0;
  let text = "";
  const localName = (raw: string): string => {
    const name = raw.trim().split(/[\s/]/)[0] ?? "";
    const colon = name.indexOf(":");
    return colon >= 0 ? name.slice(colon + 1) : name;
  };
  while (i < n) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) break;
    text += xml.slice(i, lt);
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      text += end < 0 ? xml.slice(lt + 9) : xml.slice(lt + 9, end);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt) || xml.startsWith("<!", lt)) {
      const end = xml.indexOf(">", lt + 1);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const gt = xml.indexOf(">", lt + 1);
    if (gt < 0) break;
    const inner = xml.slice(lt + 1, gt);
    if (inner.startsWith("/")) {
      const top = stack.pop();
      const t = text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim();
      if (top !== undefined && t.length > 0) {
        leaves.push({
          tag: top.lower,
          parent: stack[stack.length - 1]?.lower ?? "",
          text: t,
        });
      }
      text = "";
    } else {
      text = "";
      if (!inner.endsWith("/")) stack.push({ lower: localName(inner).toLowerCase() });
    }
    i = gt + 1;
  }
  return leaves;
}

/** The NCPDP framing characters: FS, GS and RS. */
const TELECOM_SEPARATORS = /[\x1c\x1d\x1e]/;
/** An element tag somewhere in a text. */
const XML_TAG_SHAPE = /<[A-Za-z][\w:.-]*[\s/>]/;

/**
 * Which structural scans a file earns, from its bytes first: framing characters mean Telecom,
 * a whole XML document means SCRIPT, and both signals earn both scans, since ranking one over the
 * other would leave the loser's fields unread. Only when neither fires does the extension decide,
 * case-insensitively: `.ncpdp` is Telecom and `.xml` is SCRIPT. A message embedded in a string
 * literal is not a document and gets the engine's floor only.
 */
function detectFormats(text: string, path: string): readonly ("script" | "telecom")[] {
  const t = text.replace(/^\uFEFF/, "");
  const out: ("script" | "telecom")[] = [];
  if (TELECOM_SEPARATORS.test(t)) out.push("telecom");
  const lead = t.trimStart();
  if (lead.startsWith("<") && XML_TAG_SHAPE.test(lead)) out.push("script");
  if (out.length > 0) return out;
  const lower = path.toLowerCase();
  if (lower.endsWith(".ncpdp")) return ["telecom"];
  if (lower.endsWith(".xml")) return ["script"];
  return [];
}

/** The SCRIPT findings of one document. */
function scanScript(text: string, allow: AllowList, dobs: Set<string>): PhiFinding[] {
  const out: PhiFinding[] = [];
  for (const leaf of walkXmlLeaves(text)) {
    let place: string | undefined;
    let category: Category | undefined;
    if (SCRIPT_NAME_TAGS[leaf.tag] !== undefined) {
      place = SCRIPT_NAME_TAGS[leaf.tag];
      category = "name";
    } else if (
      leaf.tag === "dateofbirth" ||
      (leaf.tag === "date" && leaf.parent === "dateofbirth")
    ) {
      place = "DateOfBirth";
      category = "dob";
    } else if (SCRIPT_ID_TAGS[leaf.tag] !== undefined) {
      place = SCRIPT_ID_TAGS[leaf.tag];
      category = "id";
    } else if (SCRIPT_ADDRESS_TAGS[leaf.tag] !== undefined) {
      place = SCRIPT_ADDRESS_TAGS[leaf.tag];
      category = "address";
    } else if (
      SCRIPT_PHONE_TAGS[leaf.tag] !== undefined &&
      (leaf.tag !== "number" || leaf.parent === "communicationnumber")
    ) {
      place = SCRIPT_PHONE_TAGS[leaf.tag];
      category = "phone";
    }
    if (place === undefined || category === undefined) continue;
    for (const rule of check(category, leaf.text, allow, dobs))
      out.push({ place: `<${place}>`, rule });
  }
  return out;
}

/** The Telecom findings of one transmission. */
function scanTelecom(text: string, allow: AllowList, dobs: Set<string>): PhiFinding[] {
  const out: PhiFinding[] = [];
  for (const token of text.split(TELECOM_SEPARATORS)) {
    if (token.length < 2) continue;
    const id = token.slice(0, 2);
    const category = TELECOM_PHI_FIELDS[id];
    if (category === undefined) continue;
    for (const rule of check(category, token.slice(2), allow, dobs)) out.push({ place: id, rule });
  }
  return out;
}

/** Every place a finding may name, declared before any file is read. */
const PLACES: readonly string[] = [
  ...Object.keys(TELECOM_PHI_FIELDS),
  ...[
    ...Object.values(SCRIPT_NAME_TAGS),
    "DateOfBirth",
    ...Object.values(SCRIPT_ID_TAGS),
    ...Object.values(SCRIPT_ADDRESS_TAGS),
    ...Object.values(SCRIPT_PHONE_TAGS),
  ].map((tag) => `<${tag}>`),
];

/** The NCPDP detector: SCRIPT leaf elements and Telecom field ids, chosen by the file's bytes. */
const NCPDP_DETECTOR: PhiDetector = {
  name: "ncpdp",
  places: PLACES,
  detect({ path, text, allow }) {
    const dobs = allowedDobs(allow);
    const out: PhiFinding[] = [];
    for (const format of detectFormats(text, path)) {
      out.push(
        ...(format === "script" ? scanScript(text, allow, dobs) : scanTelecom(text, allow, dobs)),
      );
    }
    return out;
  },
};

/** `src/`, `test/` and `scripts/`: every tracked tree that holds code or fixtures. */
const SCAN_ROOTS: readonly string[] = ["src", "test", "scripts"];

/**
 * One whole scan with this repository's axes: the engine prints its report and this returns the exit
 * code. It keeps nothing between calls, so the gate's own test can run many scans in one process.
 * The command passes no options; a test names the repository to scan and the arguments, which
 * otherwise come from the process.
 *
 * @param options - The repository root and arguments, when not the process's own.
 * @returns 0 clean, 1 hits found, 2 refusal or invocation error.
 * @example
 * scan({ repoRoot: "/tmp/scratch", argv: ["--staged"] });
 */
export function scan(options: Pick<PhiScanConfig, "repoRoot" | "argv"> = {}): number {
  return runPhiScan({
    ...options,
    exitCodes: { clean: 0, hits: 1, refuse: 2 },
    scanRoots: SCAN_ROOTS,
    isStagedReadable: (rel) =>
      !rel.toLowerCase().endsWith(".md") &&
      SCAN_ROOTS.some((root) => rel === root || rel.startsWith(`${root}/`)),
    detectors: [NCPDP_DETECTOR],
  });
}

/**
 * Whether this script is the command, rather than a module that a test or another script imports.
 * The answer is no only when `process.argv[1]` is a file other than this one, as it is in a test
 * runner's worker. A start that names no file, such as standard input or `node --import`, runs it:
 * a scan nobody asked for is seen, and one that did not run would exit 0, which reads as clean.
 */
function invokedAsCommand(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return true;
  try {
    if (!statSync(entry).isFile()) return true;
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return true;
  }
}

if (invokedAsCommand()) process.exitCode = scan();
