/**
 * `strict: true` on both parsers: a message with no warning reads as it does leniently, and the
 * first warning a lenient read would collect is thrown instead, as the parser's own error, with
 * that warning's code, message and position.
 */

import { describe, expect, it } from "vitest";

import {
  NcpdpScriptParseError,
  NcpdpTelecomParseError,
  parseScript,
  parseTelecom,
  profiles,
  SCRIPT_FATAL_CODES,
  SCRIPT_WARNING_MESSAGES,
  TELECOM_FATAL_CODES,
  TELECOM_WARNING_MESSAGES,
} from "../src/index.js";

import {
  buildHeader,
  buildResponseTransmission,
  buildTransmission,
  syntheticB1,
} from "./_helpers/build-telecom.js";

const CLEAN_SCRIPT =
  '<Message version="2017071"><Header><MessageID>SYNTH-MSG-0001</MessageID></Header>' +
  "<Body><NewRx><MedicationPrescribed><DrugDescription>Synthetic 1 MG</DrugDescription>" +
  "</MedicationPrescribed></NewRx></Body></Message>";

/** No version, and a transaction this package does not model: two warnings, in that order. */
const WARNED_SCRIPT = "<Message><Body><Zzz/></Body></Message>";

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (err) {
    return err;
  }
  throw new Error("expected a throw");
}

describe("parseScript with strict: true", () => {
  it("reads a message with no warning exactly as the lenient read does", () => {
    expect(parseScript(CLEAN_SCRIPT, { strict: true })).toEqual(parseScript(CLEAN_SCRIPT));
  });

  it("throws the first warning the lenient read collects, with its code, message and position", () => {
    const [first] = parseScript(WARNED_SCRIPT).warnings;
    expect(first).toBeDefined();
    const err = caught(() => parseScript(WARNED_SCRIPT, { strict: true }));
    expect(err).toBeInstanceOf(NcpdpScriptParseError);
    const e = err as NcpdpScriptParseError;
    expect(e.code).toBe(first?.code);
    expect(e.message).toBe(SCRIPT_WARNING_MESSAGES[first?.code ?? "NCPDP_SCRIPT_VERSION_ABSENT"]);
    expect(e.position).toEqual(first?.position);
  });

  it("stays lenient when strict is false or left out", () => {
    expect(parseScript(WARNED_SCRIPT, { strict: false }).warnings.length).toBeGreaterThan(0);
    expect(parseScript(WARNED_SCRIPT).warnings.length).toBeGreaterThan(0);
  });

  it("still throws a fatal code for input that is not a SCRIPT message", () => {
    const err = caught(() => parseScript("not xml", { strict: true }));
    expect((err as NcpdpScriptParseError).code).toBe(SCRIPT_FATAL_CODES.NCPDP_SCRIPT_NOT_XML);
  });

  it("throws even when a profile is attached", () => {
    expect(() =>
      parseScript(WARNED_SCRIPT, { strict: true, profile: profiles.surescripts }),
    ).toThrow(NcpdpScriptParseError);
  });
});

describe("parseTelecom with strict: true", () => {
  /** A claim whose header declares two transactions while it carries one: one warning. */
  const warned = buildTransmission({ transactionCode: "B1", transactionCount: "2" }, [
    [{ id: "07", fields: [["D2", "RX0000001"]] }],
  ]);

  it("reads a transmission with no warning exactly as the lenient read does", () => {
    expect(parseTelecom(syntheticB1(), { strict: true })).toEqual(parseTelecom(syntheticB1()));
  });

  it("throws the first warning the lenient read collects, with its code, message and position", () => {
    const [first] = parseTelecom(warned).warnings;
    expect(first).toBeDefined();
    const err = caught(() => parseTelecom(warned, { strict: true }));
    expect(err).toBeInstanceOf(NcpdpTelecomParseError);
    const e = err as NcpdpTelecomParseError;
    expect(e.code).toBe(first?.code);
    expect(e.message).toBe(
      TELECOM_WARNING_MESSAGES[first?.code ?? "NCPDP_TELECOM_TRANSACTION_COUNT_MISMATCH"],
    );
    expect(e.position).toEqual(first?.position);
  });

  it("throws on a warning of a response and of a vF6 transmission too", () => {
    const response = buildResponseTransmission({ transactionCode: "B1" }, [
      { id: "21", fields: [["AN", "Z"]] },
    ]);
    const vf6 = buildHeader({ version: "F6" });
    for (const raw of [response, vf6]) {
      const [first] = parseTelecom(raw).warnings;
      expect(first, raw).toBeDefined();
      const err = caught(() => parseTelecom(raw, { strict: true }));
      expect((err as NcpdpTelecomParseError).code).toBe(first?.code);
    }
  });

  it("stays lenient when strict is false or left out", () => {
    expect(parseTelecom(warned, { strict: false }).warnings.length).toBeGreaterThan(0);
    expect(parseTelecom(warned).warnings.length).toBeGreaterThan(0);
  });

  it("still throws a fatal code for empty input", () => {
    const err = caught(() => parseTelecom("", { strict: true }));
    expect((err as NcpdpTelecomParseError).code).toBe(
      TELECOM_FATAL_CODES.NCPDP_TELECOM_EMPTY_INPUT,
    );
  });
});
