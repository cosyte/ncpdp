/**
 * The generators `@cosyte/ncpdp/arbitraries` exports: the well-formed ones produce messages the
 * parsers read with no warning, and the hostile ones reach every outcome they were written to
 * reach, while the parsers stay lenient over them.
 */

import fc from "fast-check";
import { lenientNeverThrowsProperty } from "@cosyte/test-utils";
import { describe, expect, it } from "vitest";

import {
  scriptHostileInput,
  scriptMessage,
  telecomHostileInput,
  telecomTransmission,
} from "../src/arbitraries/index.js";
import {
  NcpdpScriptParseError,
  NcpdpTelecomParseError,
  parseScript,
  parseTelecom,
  SCRIPT_FATAL_CODES,
  SCRIPT_WARNING_CODES,
  TELECOM_FATAL_CODES,
  TELECOM_WARNING_CODES,
} from "../src/index.js";

/** Enough samples that every branch of a `oneof` and every constant is drawn. */
const SAMPLES = 500;

/** What one parse did: the sorted warning codes joined, or the fatal code it threw. */
function outcome(parse: () => { readonly warnings: readonly { readonly code: string }[] }): string {
  try {
    return [...new Set(parse().warnings.map((w) => w.code))].sort().join(",");
  } catch (err) {
    if (err instanceof NcpdpScriptParseError || err instanceof NcpdpTelecomParseError) {
      return `fatal:${err.code}`;
    }
    throw err;
  }
}

describe("scriptMessage", () => {
  it("generates SCRIPT messages that parse with no warning", () => {
    for (const xml of fc.sample(scriptMessage(), SAMPLES)) {
      expect(parseScript(xml).warnings, xml).toEqual([]);
    }
  });

  it("generates a NewRx and each of the three responses, on both modeled versions", () => {
    const seen = new Set<string>();
    for (const xml of fc.sample(scriptMessage(), SAMPLES)) {
      const msg = parseScript(xml);
      seen.add(`${msg.body.kind}@${msg.header.version ?? ""}`);
      if (msg.body.kind === "NewRx") {
        expect(msg.asNewRx()?.medication?.description).toMatch(/^Synthetic [0-9]+ MG$/);
        expect(msg.header.messageId).toMatch(/^SYNTH-[0-9]{4}$/);
      } else {
        expect(msg.header.relatesToMessageId).toMatch(/^SYNTH-[0-9]{4}$/);
        expect((msg.body as { readonly code?: string }).code).toMatch(/^[0-9]{3}$/);
      }
      expect(xml).toMatch(/<\/Message>$/);
    }
    for (const kind of ["NewRx", "Status", "Error", "Verify"]) {
      for (const version of ["2017071", "2023011"]) expect(seen).toContain(`${kind}@${version}`);
    }
  });
});

describe("scriptHostileInput", () => {
  it("never makes parseScript throw outside its fatal set", () => {
    const fatal = new Set<string>(Object.values(SCRIPT_FATAL_CODES));
    const known = new Set<string>(Object.values(SCRIPT_WARNING_CODES));
    lenientNeverThrowsProperty({
      arbitrary: scriptHostileInput(),
      parse: (raw: string) => parseScript(raw),
      isFatal: (err) => err instanceof NcpdpScriptParseError && fatal.has(err.code),
      getWarnings: (parsed) => (parsed as ReturnType<typeof parseScript>).warnings,
      isKnownCode: (code) => known.has(code),
    });
  });

  it("reaches each version and transaction outcome it was written for", () => {
    const seen = new Set(
      fc.sample(scriptHostileInput(), SAMPLES).map((raw) => outcome(() => parseScript(raw))),
    );
    for (const expected of [
      "fatal:NCPDP_SCRIPT_NOT_XML",
      "fatal:NCPDP_SCRIPT_UNSUPPORTED_VERSION",
      "NCPDP_SCRIPT_UNSUPPORTED_VERSION_TOLERATED",
      "NCPDP_SCRIPT_MISSING_REQUIRED_ELEMENT,NCPDP_SCRIPT_UNSUPPORTED_VERSION_TOLERATED",
      "NCPDP_SCRIPT_VERSION_ABSENT",
      "NCPDP_SCRIPT_MISSING_REQUIRED_ELEMENT,NCPDP_SCRIPT_VERSION_ABSENT",
    ]) {
      expect(seen).toContain(expected);
    }
  });
});

describe("telecomTransmission", () => {
  it("generates Telecom transmissions that parse with no warning", () => {
    for (const raw of fc.sample(telecomTransmission(), SAMPLES)) {
      expect(parseTelecom(raw).warnings).toEqual([]);
    }
  });

  it("carries a B1, B2 or B3 header and the claim fields it generated", () => {
    const codes = new Set<string>();
    for (const raw of fc.sample(telecomTransmission(), SAMPLES)) {
      const tx = parseTelecom(raw);
      codes.add(tx.header.transactionCode);
      expect(tx.header.binNumber).toBe("999999");
      expect(tx.header.versionRelease).toBe("D0");
      expect(tx.header.transactionCount).toBe("1");
      expect(tx.transactions).toHaveLength(1);
      const claim = tx.transactions[0]?.segments.find((s) => s.segmentId === "07");
      const field = (id: string): string | undefined =>
        claim?.fields.find((f) => f.id === id)?.value;
      expect(field("EM")).toBe("1");
      expect(field("D2")).toMatch(/^[0-9]{9}$/);
      expect(field("E1")).toBe("03");
      expect(field("D7")).toMatch(/^[0-9]{11}$/);
      expect(field("E7")).toMatch(/^[1-9][0-9]{0,4}$/);
      const patient = tx.transmissionSegments.find((s) => s.segmentId === "01");
      expect(patient?.fields.map((f) => [f.id, f.value])).toEqual([
        ["C4", "19800101"],
        ["C5", "1"],
      ]);
    }
    expect([...codes].sort()).toEqual(["B1", "B2", "B3"]);
  });
});

describe("telecomHostileInput", () => {
  it("never makes parseTelecom throw outside its fatal set", () => {
    const fatal = new Set<string>(Object.values(TELECOM_FATAL_CODES));
    const known = new Set<string>(Object.values(TELECOM_WARNING_CODES));
    lenientNeverThrowsProperty({
      arbitrary: telecomHostileInput(),
      parse: (raw: string) => parseTelecom(raw),
      isFatal: (err) => err instanceof NcpdpTelecomParseError && fatal.has(err.code),
      getWarnings: (parsed) => (parsed as ReturnType<typeof parseTelecom>).warnings,
      isKnownCode: (code) => known.has(code),
    });
  });

  it("reaches a fatal, a clean read behind a valid header, and framing warnings", () => {
    const seen = new Set(
      fc.sample(telecomHostileInput(), SAMPLES).map((raw) => outcome(() => parseTelecom(raw))),
    );
    expect(seen).toContain("fatal:NCPDP_TELECOM_NO_HEADER");
    expect(seen).toContain("");
    expect(seen).toContain("NCPDP_TELECOM_MISSING_SEGMENT_ID");
  });

  it("puts a B1 header in front of the garbled bodies, and framing characters inside them", () => {
    const samples = fc.sample(telecomHostileInput(), SAMPLES);
    const headed = samples.filter((raw) => raw.startsWith("999999D0B1"));
    expect(headed.length).toBeGreaterThan(0);
    for (const ch of ["\x1c", "\x1d", "\x1e"]) {
      expect(
        headed.some((raw) => raw.slice(57).includes(ch)),
        JSON.stringify(ch),
      ).toBe(true);
    }
  });
});
