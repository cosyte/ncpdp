import { describe, expect, it } from "vitest";

import {
  parseTelecom,
  claim,
  detectVersion,
  decodeD0Header,
  undecodedHeader,
  splitWithOffsets,
  tokenizeBody,
  tokenizeTransactions,
  findSegment,
  fieldValue,
  fieldValues,
  serializeTelecom,
  impliedThreeDecimal,
  telecomQuantity,
  NcpdpTelecomParseError,
  TELECOM_FATAL_CODES,
  TELECOM_WARNING_CODES,
  type NcpdpTelecomWarning,
} from "../../src/telecom/index.js";
import * as telecom from "../../src/telecom/index.js";
import { profiles } from "../../src/profiles/index.js";
import {
  FS,
  GS,
  buildHeader,
  buildResponseHeader,
  buildTransmission,
  syntheticB1,
} from "../_helpers/build-telecom.js";

describe("telecom header", () => {
  it("detects the D.0 version stamp at offset 6", () => {
    expect(detectVersion(buildHeader()).kind).toBe("d0");
  });

  it("detects the F6 stamp and classifies it not-decoded", () => {
    const raw = "12345678F6B1".padEnd(60, " ");
    expect(detectVersion(raw)).toEqual({ kind: "f6", stamp: "F6" });
  });

  it("treats an unrecognized stamp as unsupported", () => {
    const raw = "123456ZZB1".padEnd(60, " ");
    const v = detectVersion(raw);
    expect(v.kind).toBe("unsupported");
  });

  it("decodes and trims fixed positional fields, preserving id leading zeros", () => {
    const h = decodeD0Header(
      buildHeader({ bin: "012345", transactionCode: "B1", providerId: "0009876543" }),
    );
    expect(h.binNumber).toBe("012345");
    expect(h.transactionCode).toBe("B1");
    expect(h.serviceProviderId).toBe("0009876543");
    expect(h.versionRelease).toBe("D0");
  });

  it("undecodedHeader surfaces only the version stamp", () => {
    const h = undecodedHeader("F6");
    expect(h.versionRelease).toBe("F6");
    expect(h.binNumber).toBe("");
    expect(Object.isFrozen(h)).toBe(true);
  });
});

describe("splitWithOffsets", () => {
  it("carries absolute offsets and keeps empty pieces", () => {
    expect(splitWithOffsets(`${FS}D7123`, FS, 56)).toEqual([
      { text: "", offset: 56 },
      { text: "D7123", offset: 57 },
    ]);
  });
});

describe("tokenizeBody", () => {
  it("decodes the AM-led segment id and field tokens", () => {
    const warnings: NcpdpTelecomWarning[] = [];
    const body = `AM07${FS}D7123`;
    const segs = tokenizeBody(body, 56, warnings);
    expect(segs[0]?.segmentId).toBe("07");
    expect(segs[0]?.name).toBe("Claim");
    expect(segs[0]?.fields[0]).toMatchObject({ id: "D7", value: "123" });
    expect(warnings).toHaveLength(0);
  });

  it("reads the first transaction only, and says so by returning only its segments", () => {
    // `tokenizeBody` is the single-transaction view. It reads the first
    // transaction and raises nothing about the rest, because it is not the
    // function that decides what a transmission carried: `tokenizeTransactions`
    // (and `parseTelecom` through it) reads every transaction, and
    // `test/telecom/multi-transaction.test.ts` holds that contract.
    const warnings: NcpdpTelecomWarning[] = [];
    const body = `${GS}AM07${GS}AM04`;
    const segs = tokenizeBody(body, 56, warnings);
    expect(segs).toHaveLength(1);
    expect(segs[0]?.segmentId).toBe("07");
    expect(warnings).toHaveLength(0);
    expect(tokenizeTransactions(body, 56)).toHaveLength(2);
  });

  it("warns on an unknown segment code but preserves it", () => {
    const warnings: NcpdpTelecomWarning[] = [];
    const segs = tokenizeBody(`AM99${FS}D7X`, 56, warnings);
    expect(segs[0]?.segmentId).toBe("99");
    expect(segs[0]?.name).toBeUndefined();
    expect(warnings.map((w) => w.code)).toContain(
      TELECOM_WARNING_CODES.NCPDP_TELECOM_UNKNOWN_SEGMENT,
    );
  });

  it("warns when a segment does not start with AM, leaving id empty", () => {
    const warnings: NcpdpTelecomWarning[] = [];
    const segs = tokenizeBody(`D7123`, 56, warnings);
    expect(segs[0]?.segmentId).toBe("");
    expect(segs[0]?.fields[0]?.id).toBe("D7");
    expect(warnings.map((w) => w.code)).toContain(
      TELECOM_WARNING_CODES.NCPDP_TELECOM_MISSING_SEGMENT_ID,
    );
  });

  it("warns on a too-short field token but preserves it verbatim", () => {
    const warnings: NcpdpTelecomWarning[] = [];
    const segs = tokenizeBody(`AM07${FS}X`, 56, warnings);
    expect(segs[0]?.fields[0]).toMatchObject({ id: "", value: "X" });
    expect(warnings.map((w) => w.code)).toContain(
      TELECOM_WARNING_CODES.NCPDP_TELECOM_MALFORMED_FIELD,
    );
  });
});

describe("impliedThreeDecimal / telecomQuantity", () => {
  it("applies the implied 3-place decimal string-wise", () => {
    expect(impliedThreeDecimal("30000")).toBe("30.000");
    expect(impliedThreeDecimal("5")).toBe("0.005");
    expect(impliedThreeDecimal("500")).toBe("0.500");
  });

  it("returns undefined for non-digit input", () => {
    expect(impliedThreeDecimal("3.0")).toBeUndefined();
    expect(impliedThreeDecimal("")).toBeUndefined();
  });

  it("wraps a quantity preserving source and validity", () => {
    expect(telecomQuantity("30000")).toEqual({
      source: "30000",
      isValid: true,
      impliedDecimal: "30.000",
    });
    expect(telecomQuantity("x")).toEqual({ source: "x", isValid: false });
  });
});

describe("parseTelecom fatals", () => {
  it("throws NCPDP_TELECOM_EMPTY_INPUT on blank input", () => {
    expect(() => parseTelecom("   ")).toThrowError(
      expect.objectContaining({ code: TELECOM_FATAL_CODES.NCPDP_TELECOM_EMPTY_INPUT }),
    );
  });

  it("throws NO_HEADER when too short to hold the fixed header", () => {
    expect(() => parseTelecom("123456D0B1")).toThrowError(
      expect.objectContaining({ code: TELECOM_FATAL_CODES.NCPDP_TELECOM_NO_HEADER }),
    );
  });

  it("throws UNSUPPORTED_VERSION on an untrusted stamp", () => {
    const raw = buildHeader({ version: "ZZ" });
    expect(() => parseTelecom(raw)).toThrowError(
      expect.objectContaining({ code: TELECOM_FATAL_CODES.NCPDP_TELECOM_UNSUPPORTED_VERSION }),
    );
  });

  it("throws INVALID_FRAMING when the body has content but no separators", () => {
    const raw = buildHeader() + "PLAINTEXTBODYNOFRAMING";
    expect(() => parseTelecom(raw)).toThrowError(
      expect.objectContaining({ code: TELECOM_FATAL_CODES.NCPDP_TELECOM_INVALID_FRAMING }),
    );
  });

  it("is a real NcpdpTelecomParseError carrying a position", () => {
    try {
      parseTelecom("");
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(NcpdpTelecomParseError);
      expect((err as NcpdpTelecomParseError).position?.byteOffset).toBe(0);
    }
  });
});

describe("parseTelecom F6", () => {
  it("recognizes but does not decode F6, warning and leaving the body untokenized", () => {
    const raw = "12345678F6B1".padEnd(80, " ");
    const t = parseTelecom(raw);
    expect(t.header.versionRelease).toBe("F6");
    expect(t.segments).toHaveLength(0);
    expect(t.warnings.map((w) => w.code)).toContain(
      TELECOM_WARNING_CODES.NCPDP_TELECOM_VF6_NOT_DECODED,
    );
  });
});

describe("parseTelecom + claim (B1)", () => {
  it("decodes the header and lifts the safety fields", () => {
    const t = parseTelecom(syntheticB1());
    expect(t.header.transactionCode).toBe("B1");
    expect(t.transactionCount).toBe("1");

    const c = claim(t);
    expect(c?.transactionCode).toBe("B1");
    expect(c?.cardholderId).toBe("SYNTHCARD01");
    expect(c?.groupId).toBe("GRP123");
    expect(c?.personCode).toBe("01");
    expect(c?.dateOfBirth).toBe("19800101");
    expect(c?.genderCode).toBe("1");
    expect(c?.prescriptionReferenceNumber).toBe("RX0000001");
    expect(c?.fillNumber).toBe("00");
    expect(c?.product).toEqual({
      id: "00093123456",
      qualifier: "03",
    });
    expect(c?.quantityDispensed?.impliedDecimal).toBe("30.000");
    expect(c?.daysSupply?.source).toBe("30");
    expect(c?.dispenseAsWritten).toBe("0");
    expect(c?.prescriberId).toBe("1700000000");
    expect(c?.prescriberIdQualifier).toBe("01");
  });

  it("accepts a Buffer and decodes equivalently", () => {
    const c = claim(parseTelecom(Buffer.from(syntheticB1(), "latin1")));
    expect(c?.product?.id).toBe("00093123456");
  });

  it("accepts a plain Uint8Array, not only a Buffer, and decodes it as latin1", () => {
    const bytes = Uint8Array.from(syntheticB1(), (ch) => ch.charCodeAt(0));
    expect(Buffer.isBuffer(bytes)).toBe(false);
    const c = claim(parseTelecom(bytes));
    expect(c?.product?.id).toBe("00093123456");
  });

  it("decodes only the bytes a Uint8Array view covers, not the whole buffer behind it", () => {
    const text = syntheticB1();
    const backing = new Uint8Array(text.length + 8);
    backing.fill(0x41);
    backing.set(
      Uint8Array.from(text, (ch) => ch.charCodeAt(0)),
      4,
    );
    const view = backing.subarray(4, 4 + text.length);
    expect(parseTelecom(view)).toEqual(parseTelecom(text));
  });

  it("decodes bytes as latin1 when the options name no encoding", () => {
    // A byte above 0x7F tells latin1 from UTF-8: alone, 0xE9 is "\u00e9" in latin1 and is not
    // valid UTF-8.
    const text = buildTransmission({ transactionCode: "B1" }, [
      [{ id: "07", fields: [["D2", "RX\u00e90001"]] }],
    ]);
    const bytes = Uint8Array.from(text, (ch) => ch.charCodeAt(0));
    expect(parseTelecom(bytes)).toEqual(parseTelecom(text));
  });

  it("decodes bytes with the encoding the options name", () => {
    const text = syntheticB1();
    const utf16 = Buffer.from(text, "utf16le");
    const bytes = new Uint8Array(utf16.buffer, utf16.byteOffset, utf16.byteLength);
    expect(parseTelecom(bytes, { encoding: "utf16le" })).toEqual(parseTelecom(text));
  });

  it("claim is undefined when there are no segments (header only)", () => {
    const t = parseTelecom(buildHeader());
    expect(t.segments).toHaveLength(0);
    expect(claim(t)).toBeUndefined();
  });

  it("a product with an unrecognized qualifier has no meaning but is preserved", () => {
    const raw = buildTransmission({ transactionCode: "B1" }, [
      [
        {
          id: "07",
          fields: [
            ["E1", "99"],
            ["D7", "X"],
          ],
        },
      ],
    ]);
    expect(claim(parseTelecom(raw))?.product).toEqual({ id: "X", qualifier: "99" });
  });

  // No 436-E1 label table ships, so no qualifier carries a meaning: the once-labeled
  // qualifier 03 and the never-labeled qualifier 99 now read identically.
  it("surfaces qualifier and product id verbatim and no qualifier meaning at all", () => {
    const c = claim(parseTelecom(syntheticB1()));
    expect(c?.product).toEqual({ id: "00093123456", qualifier: "03" });
    expect(c?.product).not.toHaveProperty("qualifierMeaning");
    expect(Object.keys(c?.product ?? {}).sort()).toEqual(["id", "qualifier"]);
    expect(telecom).not.toHaveProperty("PRODUCT_QUALIFIER_MEANINGS");
  });

  it("surfaces a half-present product: whichever of id and qualifier arrived, verbatim", () => {
    const build = (fields: readonly (readonly [string, string])[]) =>
      claim(
        parseTelecom(
          buildTransmission({ transactionCode: "B1" }, [[{ id: "07", fields: [...fields] }]]),
        ),
      )?.product;

    expect(build([["D7", "00093123456"]])).toEqual({ id: "00093123456", qualifier: "" });
    expect(build([["E1", "03"]])).toEqual({ id: "", qualifier: "03" });
    // Neither present: no product view at all, rather than an empty one.
    expect(build([["D2", "RX0000001"]])).toBeUndefined();
  });

  it("absence of a qualifier meaning never implies the value is invalid", () => {
    const raw = buildTransmission({ transactionCode: "B1" }, [
      [
        {
          id: "07",
          fields: [
            ["E1", "03"],
            ["D7", "00093123456"],
          ],
        },
      ],
    ]);
    const t = parseTelecom(raw);
    // A well-formed, previously-labeled qualifier raises no warning and no error just
    // because the package stopped labeling it.
    expect(t.warnings).toEqual([]);
    expect(claim(t)?.product).toEqual({ id: "00093123456", qualifier: "03" });
  });

  it("findSegment / fieldValue locate by code and id", () => {
    const t = parseTelecom(syntheticB1());
    expect(findSegment(t.segments, "07")?.name).toBe("Claim");
    expect(fieldValue(findSegment(t.segments, "07"), "D7")).toBe("00093123456");
    expect(fieldValue(undefined, "D7")).toBeUndefined();
  });

  it("does not promote an off-shape AM value to segmentId, and drops no byte", () => {
    // A dropped field separator runs the rest of the segment into the Segment
    // Identification. Those bytes are claim data, not an identifier.
    const raw = buildHeader() + `AM07D2RX0000001D700093123456${FS}ZZSYNTH`;
    const t = parseTelecom(raw);
    const seg = t.segments[0];

    expect(seg?.segmentId).toBe("");
    expect(seg?.name).toBeUndefined();
    expect(seg?.fields[0]).toMatchObject({ id: "AM", value: "07D2RX0000001D700093123456" });
    expect(t.warnings.map((w) => w.code)).toContain(
      TELECOM_WARNING_CODES.NCPDP_TELECOM_MALFORMED_SEGMENT_ID,
    );
    // No UNKNOWN_SEGMENT: there is no segment code to call unknown.
    expect(t.warnings.map((w) => w.code)).not.toContain(
      TELECOM_WARNING_CODES.NCPDP_TELECOM_UNKNOWN_SEGMENT,
    );
    // Nothing is lost, so the transmission still round-trips byte for byte.
    expect(serializeTelecom(t)).toBe(raw);
  });

  it("still names a 2-character segment code it does not model", () => {
    const t = parseTelecom(buildHeader() + `AM99${FS}ZZSYNTH`);
    expect(t.segments[0]?.segmentId).toBe("99");
    expect(t.warnings.map((w) => w.code)).toEqual([
      TELECOM_WARNING_CODES.NCPDP_TELECOM_UNKNOWN_SEGMENT,
    ]);
  });

  it("a parsed transaction is frozen", () => {
    const t = parseTelecom(syntheticB1());
    expect(Object.isFrozen(t)).toBe(true);
    expect(Object.isFrozen(t.segments)).toBe(true);
    expect(Object.isFrozen(t.warnings)).toBe(true);
  });
});

describe("parseTelecom: profile attribution on every path", () => {
  it("attaches the profile to a response and to an F6 transmission", () => {
    const response = parseTelecom(
      buildResponseHeader({ transactionCode: "B1" }) + GS + "AM21" + FS + "ANP",
      { profile: profiles.pbm },
    );
    expect(response.kind).toBe("response");
    expect(response.profile?.name).toBe("pbm");

    const f6 = parseTelecom("12345678F6B1".padEnd(80, " "), { profile: profiles.pbm });
    expect(f6.header.versionRelease).toBe("F6");
    expect(f6.profile?.name).toBe("pbm");
  });
});

describe("tokenizer helpers on empty input", () => {
  it("tokenizeBody returns no segments and no warnings for an empty body", () => {
    const warnings: NcpdpTelecomWarning[] = [];
    expect(tokenizeBody("", 56, warnings)).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("fieldValues returns an empty list when the segment is absent", () => {
    expect(fieldValues(undefined, "FB")).toEqual([]);
  });
});

describe("NcpdpTelecomParseError: position is optional", () => {
  it("carries no position when constructed without one", () => {
    const err = new NcpdpTelecomParseError(TELECOM_FATAL_CODES.NCPDP_TELECOM_EMPTY_INPUT);
    expect(err.code).toBe(TELECOM_FATAL_CODES.NCPDP_TELECOM_EMPTY_INPUT);
    expect(err.position).toBeUndefined();
    expect(
      new NcpdpTelecomParseError(TELECOM_FATAL_CODES.NCPDP_TELECOM_EMPTY_INPUT, {}).position,
    ).toBeUndefined();
  });
});
