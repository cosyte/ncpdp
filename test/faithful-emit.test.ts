/**
 * Emit is faithful by default: a model a parser returned serializes to the text it was read from,
 * and `normalize: true`, a copy of the model, or a built model gives the canonical form.
 */
import { describe, expect, it } from "vitest";

import { recordSource, sourceOf } from "../src/common/source.js";
import {
  buildNewRx,
  buildTelecomRequest,
  parseScript,
  parseTelecom,
  profiles,
  ScriptMessage,
  serializeScript,
  serializeTelecom,
} from "../src/index.js";
import { buildHeader, buildSegment, FS, RS } from "./_helpers/build-telecom.js";

const NORMALIZE = { normalize: true } as const;

/** A claim whose segment carries a doubled Field Separator and ends on a Segment Separator. */
const QUIRKY_CLAIM = `${buildHeader()}AM07${FS}${FS}D2RX0000001${RS}`;
/** The same claim as the canonical writer spells it. */
const CANONICAL_CLAIM = `${buildHeader()}AM07${FS}D2RX0000001`;

/** A SCRIPT message with a namespace prefix, a comment, and indentation the model does not keep. */
const QUIRKY_SCRIPT =
  '<?xml version="1.0"?>\n<ns:Message xmlns:ns="http://www.ncpdp.org/schema/SCRIPT" version="2017071">' +
  "\n  <!-- synthetic -->\n  <ns:Header><ns:MessageID>SYNTH-FAITH-1</ns:MessageID></ns:Header>" +
  "<ns:Body><ns:Status><ns:Code>010</ns:Code></ns:Status></ns:Body></ns:Message>\n";

describe("Telecom emit", () => {
  it("gives back a quirky transmission as it was read, and normalizes on request", () => {
    const t = parseTelecom(QUIRKY_CLAIM);
    expect(serializeTelecom(t)).toBe(QUIRKY_CLAIM);
    expect(serializeTelecom(t, {})).toBe(QUIRKY_CLAIM);
    expect(serializeTelecom(t, { normalize: false })).toBe(QUIRKY_CLAIM);
    expect(serializeTelecom(t, NORMALIZE)).toBe(CANONICAL_CLAIM);
  });

  it("writes a copy of a parsed model in canonical form, from what the copy holds", () => {
    const t = parseTelecom(QUIRKY_CLAIM);
    expect(serializeTelecom({ ...t })).toBe(CANONICAL_CLAIM);
    expect(serializeTelecom(structuredClone(t))).toBe(CANONICAL_CLAIM);
  });

  it("gives back an F6 transmission, which this reader does not decode, as it was read", () => {
    const raw = "12345678F6B1".padEnd(60, " ");
    const t = parseTelecom(raw);
    expect(t.segments).toHaveLength(0);
    expect(serializeTelecom(t)).toBe(raw);
    expect(serializeTelecom(t, NORMALIZE)).not.toBe(raw);
  });

  it("gives back the decoded text of a byte input", () => {
    const raw = `${buildHeader()}${buildSegment({ id: "07", fields: [["D2", "RX0000002"]] })}`;
    const bytes = new TextEncoder().encode(raw);
    expect(serializeTelecom(parseTelecom(bytes))).toBe(raw);
  });

  it("gives back what was read under a profile too", () => {
    const t = parseTelecom(QUIRKY_CLAIM, { profile: profiles.pbm });
    expect(t.profile?.name).toBe("pbm");
    expect(serializeTelecom(t)).toBe(QUIRKY_CLAIM);
  });

  it("writes a built request in canonical form", () => {
    const t = buildTelecomRequest({
      header: { transactionCode: "B1", binNumber: "999999", serviceProviderId: "1234567890" },
      segments: [{ segmentId: "07", fields: [{ id: "D2", value: "RX0000003" }] }],
    });
    expect(sourceOf(t)).toBeUndefined();
    expect(serializeTelecom(t)).toBe(serializeTelecom(t, NORMALIZE));
  });

  it("keeps the read text off every enumerable surface of the model", () => {
    const t = parseTelecom(QUIRKY_CLAIM);
    expect(Object.isFrozen(t)).toBe(true);
    expect(JSON.stringify(t)).not.toContain(`${FS}${FS}`);
    expect(Object.keys(t)).toEqual(Object.keys({ ...t }));
    expect(t).toStrictEqual({ ...t });
  });
});

describe("SCRIPT emit", () => {
  it("gives back a quirky document as it was read, and normalizes on request", () => {
    const message = parseScript(QUIRKY_SCRIPT);
    expect(serializeScript(message)).toBe(QUIRKY_SCRIPT);
    expect(message.toString()).toBe(QUIRKY_SCRIPT);
    expect(`${message.toString()}`).toBe(QUIRKY_SCRIPT);
    const canonical = serializeScript(message, NORMALIZE);
    expect(canonical).not.toBe(QUIRKY_SCRIPT);
    expect(canonical.startsWith('<Message version="2017071">')).toBe(true);
    expect(parseScript(canonical).header).toEqual(message.header);
  });

  it("writes a message rebuilt from a parsed one in canonical form", () => {
    const message = parseScript(QUIRKY_SCRIPT);
    const copy = new ScriptMessage({
      header: message.header,
      body: message.body,
      warnings: message.warnings,
    });
    expect(serializeScript(copy)).toBe(serializeScript(message, NORMALIZE));
    expect(copy.toString()).toBe(serializeScript(message, NORMALIZE));
  });

  it("does not carry the read text of one parse onto a message built after it", () => {
    parseScript(QUIRKY_SCRIPT);
    const built = buildNewRx({ medication: { description: "Synthetic Drug 5 MG" } });
    expect(sourceOf(built)).toBeUndefined();
    expect(serializeScript(built)).toBe(serializeScript(built, NORMALIZE));
  });

  it("does not carry the read text of a parse that threw onto the next message", () => {
    expect(() =>
      parseScript("<Message><Body><Status/></Body></Message>", { strict: true }),
    ).toThrow();
    const after = new ScriptMessage({ header: {}, body: { kind: "Status" }, warnings: [] });
    expect(sourceOf(after)).toBeUndefined();
  });
});

describe("the read text", () => {
  it("is read back from a model it was recorded on, and from nothing else", () => {
    const model = recordSource({ kind: "request" }, "SYNTH-TEXT");
    expect(sourceOf(model)).toBe("SYNTH-TEXT");
    expect(sourceOf({ kind: "request" })).toBeUndefined();
    expect(sourceOf({ ...model })).toBeUndefined();
  });

  it("is kept under the registered symbol, so another copy of this module reads it", () => {
    const model = {};
    Object.defineProperty(model, Symbol.for("@cosyte/ncpdp/source"), { value: "SYNTH-OTHER" });
    expect(sourceOf(model)).toBe("SYNTH-OTHER");
  });

  it("is ignored when what sits under the symbol is not text", () => {
    const model = {};
    Object.defineProperty(model, Symbol.for("@cosyte/ncpdp/source"), { value: 42 });
    expect(sourceOf(model)).toBeUndefined();
  });

  it("is not enumerable and cannot be changed", () => {
    const model = recordSource({}, "SYNTH-TEXT");
    const descriptor = Object.getOwnPropertyDescriptor(model, Symbol.for("@cosyte/ncpdp/source"));
    expect(descriptor).toEqual({
      value: "SYNTH-TEXT",
      enumerable: false,
      writable: false,
      configurable: false,
    });
    expect(Object.getOwnPropertySymbols({ ...model })).toEqual([]);
  });
});
