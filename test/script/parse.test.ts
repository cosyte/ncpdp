import { describe, expect, it } from "vitest";

import {
  parseScript,
  newRx,
  NcpdpScriptParseError,
  SCRIPT_FATAL_CODES,
  SCRIPT_WARNING_CODES,
  SCRIPT_TRANSACTION_NAMES,
} from "../../src/index.js";
import { loadScriptFixture } from "../_helpers/load-fixture.js";

describe("parseScript: fatal paths", () => {
  it("throws NCPDP_SCRIPT_EMPTY_INPUT on empty / whitespace input", () => {
    for (const raw of ["", "   ", "\n\t"]) {
      expect(() => parseScript(raw)).toThrowError(NcpdpScriptParseError);
      try {
        parseScript(raw);
      } catch (err) {
        expect((err as NcpdpScriptParseError).code).toBe(
          SCRIPT_FATAL_CODES.NCPDP_SCRIPT_EMPTY_INPUT,
        );
      }
    }
  });

  it("throws NOT_XML on non-XML input", () => {
    try {
      parseScript("this is not xml at all");
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as NcpdpScriptParseError).code).toBe(SCRIPT_FATAL_CODES.NCPDP_SCRIPT_NOT_XML);
    }
  });

  it("refuses a DOCTYPE/ENTITY payload as NOT_XML (XXE boundary)", () => {
    const billionLaughs = `<?xml version="1.0"?>
      <!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;">]>
      <Message version="2017071"><Body><NewRx/></Body></Message>`;
    try {
      parseScript(billionLaughs);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as NcpdpScriptParseError).code).toBe(SCRIPT_FATAL_CODES.NCPDP_SCRIPT_NOT_XML);
    }
  });

  it("throws NO_MESSAGE_ROOT when the root is not <Message>", () => {
    try {
      parseScript("<NotAMessage><Body/></NotAMessage>");
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as NcpdpScriptParseError).code).toBe(
        SCRIPT_FATAL_CODES.NCPDP_SCRIPT_NO_MESSAGE_ROOT,
      );
    }
  });

  it("throws UNSUPPORTED_VERSION on a pre-XML legacy version", () => {
    try {
      parseScript(loadScriptFixture("legacy-version.xml"));
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as NcpdpScriptParseError).code).toBe(
        SCRIPT_FATAL_CODES.NCPDP_SCRIPT_UNSUPPORTED_VERSION,
      );
    }
  });
});

describe("parseScript: NewRx structural read", () => {
  it("extracts header, patient, pharmacy, prescriber, and medication", () => {
    const msg = parseScript(loadScriptFixture("newrx-basic.xml"));

    expect(msg.header.version).toBe("2017071");
    expect(msg.header.messageId).toBe("SYNTH-MSG-0001");
    expect(msg.header.to).toBe("SurescriptsTestPharmacy");
    expect(msg.header.sentTime).toBe("2026-01-15T09:30:00Z");
    expect(msg.warnings).toHaveLength(0);

    const rx = newRx(msg);
    expect(rx).toBeDefined();
    expect(rx?.patient?.name?.lastName).toBe("Testpatient");
    expect(rx?.patient?.name?.firstName).toBe("Avery");
    expect(rx?.patient?.gender).toBe("F");
    expect(rx?.patient?.dateOfBirth).toBe("1990-04-12");

    expect(rx?.pharmacy?.businessName).toBe("Synthetic Community Pharmacy");
    expect(rx?.pharmacy?.identification?.npi).toBe("1999999999");

    expect(rx?.prescriber?.name?.lastName).toBe("Testprescriber");
    expect(rx?.prescriber?.identification?.npi).toBe("1888888888");

    const med = rx?.medication;
    expect(med?.description).toBe("Amoxicillin 500 MG Oral Capsule");
    expect(med?.coded?.productCode?.value).toBe("00093310501");
    expect(med?.coded?.productCode?.system).toBe("NDC");
    expect(med?.quantity?.value?.source).toBe("30");
    expect(med?.quantity?.value?.isValid).toBe(true);
    expect(med?.quantity?.unitOfMeasure).toBe("C48480");
    expect(med?.daysSupply?.source).toBe("10");
    expect(med?.numberOfRefills).toBe("1");
    expect(med?.writtenDate).toBe("2026-01-15");
    expect(med?.sigText).toBe("Take 1 capsule by mouth three times daily for 10 days.");
  });

  it("surfaces both coded drug and explicit strength, never reconciling, and warns", () => {
    const msg = parseScript(loadScriptFixture("newrx-coded-and-strength.xml"));
    const med = newRx(msg)?.medication;

    expect(med?.coded?.productCode?.value).toBe("00185010201");
    expect(med?.coded?.drugDbCode?.value).toBe("314076");
    expect(med?.coded?.drugDbCode?.system).toBe("RXNORM");
    expect(med?.strength?.value).toBe("10");
    expect(med?.strength?.form).toBe("C42998");
    expect(med?.strength?.unitOfMeasure).toBe("C28253");
    expect(med?.directions).toBe("Take 1 tablet by mouth once daily.");

    const codes = msg.warnings.map((w) => w.code);
    expect(codes).toContain(SCRIPT_WARNING_CODES.NCPDP_SCRIPT_STRENGTH_CODED_AND_EXPLICIT);
  });

  it("warns VERSION_ABSENT but still parses best-effort", () => {
    const msg = parseScript(loadScriptFixture("newrx-no-version.xml"));
    expect(msg.header.version).toBeUndefined();
    expect(msg.warnings.map((w) => w.code)).toContain(
      SCRIPT_WARNING_CODES.NCPDP_SCRIPT_VERSION_ABSENT,
    );
    expect(newRx(msg)?.medication?.description).toBe("Metformin 500 MG Oral Tablet");
  });

  it("warns UNSUPPORTED_VERSION_TOLERATED for an unknown 7-digit version", () => {
    const raw = '<Message version="2099001"><Body><NewRx/></Body></Message>';
    const msg = parseScript(raw);
    expect(msg.warnings.map((w) => w.code)).toContain(
      SCRIPT_WARNING_CODES.NCPDP_SCRIPT_UNSUPPORTED_VERSION_TOLERATED,
    );
  });
});

describe("parseScript: vendor variant shapes", () => {
  it("tolerates alternate element shapes (own-text dates/codes, DrugDBCode attr, Refills/Value)", () => {
    const msg = parseScript(loadScriptFixture("newrx-variant-shapes.xml"));
    const rx = newRx(msg);

    expect(rx?.patient?.dateOfBirth).toBe("1980-01-01");
    expect(rx?.patient?.gender).toBe("U");
    expect(rx?.patient?.name?.firstName).toBeUndefined();
    expect(rx?.prescriber?.name?.lastName).toBe("Variantmd");
    expect(rx?.prescriber?.identification).toBeUndefined();

    const med = rx?.medication;
    expect(med?.coded?.productCode).toBeUndefined();
    expect(med?.coded?.drugDbCode?.value).toBe("387467008");
    expect(med?.coded?.drugDbCode?.system).toBe("SNOMED");
    expect(med?.strength).toBeUndefined();
    expect(med?.quantity?.unitOfMeasure).toBe("each");
    expect(med?.numberOfRefills).toBe("2");
    expect(med?.writtenDate).toBe("2026-03-01");

    // No coded+explicit-strength collision here, so no such warning.
    expect(msg.warnings.map((w) => w.code)).not.toContain(
      SCRIPT_WARNING_CODES.NCPDP_SCRIPT_STRENGTH_CODED_AND_EXPLICIT,
    );
  });
});

describe("parseScript: empty-element edge cases", () => {
  it("treats empty elements as absent and reads DrugDBCode child Code/Qualifier", () => {
    const msg = parseScript(loadScriptFixture("newrx-edge-empties.xml"));
    const rx = newRx(msg);

    expect(rx?.patient?.gender).toBeUndefined();
    expect(rx?.patient?.dateOfBirth).toBeUndefined();
    expect(rx?.pharmacy?.businessName).toBeUndefined();
    // Pharmacy had only an empty BusinessName → the whole pharmacy collapses to undefined.
    expect(rx?.pharmacy).toBeUndefined();

    const med = rx?.medication;
    // Empty ProductCode is skipped; DrugDBCode resolves via its child elements.
    expect(med?.coded?.productCode).toBeUndefined();
    expect(med?.coded?.drugDbCode?.value).toBe("198440");
    expect(med?.coded?.drugDbCode?.system).toBe("RXNORM");
    expect(med?.quantity?.value?.source).toBe("20");
    expect(med?.quantity?.unitOfMeasure).toBeUndefined();
    expect(med?.writtenDate).toBeUndefined();
  });
});

describe("parseScript: non-NewRx transactions", () => {
  it("surfaces an unsupported transaction with a warning, not a throw", () => {
    const msg = parseScript(loadScriptFixture("unsupported-transaction.xml"));
    expect(msg.body.kind).toBe("unsupported");
    if (msg.body.kind === "unsupported") {
      expect(msg.body.transaction).toBe("RxFill");
    }
    expect(newRx(msg)).toBeUndefined();
    expect(msg.warnings.map((w) => w.code)).toContain(
      SCRIPT_WARNING_CODES.NCPDP_SCRIPT_UNSUPPORTED_TRANSACTION,
    );
  });

  it("names an unmodeled transaction only from the closed SCRIPT vocabulary", () => {
    for (const name of SCRIPT_TRANSACTION_NAMES) {
      const msg = parseScript(`<Message version="2017071"><Body><${name}/></Body></Message>`);
      if (msg.body.kind === "unsupported") expect(msg.body.transaction).toBe(name);
    }
  });

  it("leaves the transaction unnamed for a sender-chosen element name", () => {
    const msg = parseScript(
      `<Message version="2017071"><Body><SomeVendorExtension><Note>x</Note>` +
        `</SomeVendorExtension></Body></Message>`,
    );
    expect(msg.body.kind).toBe("unsupported");
    if (msg.body.kind === "unsupported") expect(msg.body.transaction).toBeUndefined();
    // The position stops at the body rather than descending into that name.
    const w = msg.warnings.find(
      (x) => x.code === SCRIPT_WARNING_CODES.NCPDP_SCRIPT_UNSUPPORTED_TRANSACTION,
    );
    expect(w?.position.path).toBe("/Message/Body");
    expect(`${w?.message ?? ""} ${w?.position.path ?? ""}`).not.toContain("SomeVendorExtension");
  });

  // The refusal added for the unmodeled-transaction emit path is on EMIT only.
  // Reading one is unchanged: it parses, it warns, and the warning sits at the
  // body. This case replaces the one that used to assert the emitted placeholder
  // element (`<UnsupportedTransaction/>`), which no longer exists; the refusal
  // itself is asserted in `test/script/serialize.test.ts`.
  it("still parses an unmodeled transaction and warns at the body, named or not", () => {
    const named = parseScript(
      `<Message version="2017071"><Body><RxFill><Note>x</Note></RxFill></Body></Message>`,
    );
    const unnamed = parseScript(
      `<Message version="2017071"><Body><SomeVendorExtension><Note>x</Note>` +
        `</SomeVendorExtension></Body></Message>`,
    );
    for (const msg of [named, unnamed]) {
      expect(msg.body.kind).toBe("unsupported");
      const w = msg.warnings.find(
        (x) => x.code === SCRIPT_WARNING_CODES.NCPDP_SCRIPT_UNSUPPORTED_TRANSACTION,
      );
      expect(w).toBeDefined();
      expect(w?.position.path).toBe("/Message/Body");
    }
    // A message with no <Body> at all reads the same way, and still does not throw.
    const bodyless = parseScript("<Message/>");
    expect(bodyless.body.kind).toBe("unsupported");
    expect(bodyless.warnings.map((w) => w.code)).toContain(
      SCRIPT_WARNING_CODES.NCPDP_SCRIPT_UNSUPPORTED_TRANSACTION,
    );
  });
});

/**
 * A shape check on one fixture, and **not** the PHI gate. It plants nothing, so
 * it can only ever look for values in warnings those values could not reach:
 * this fixture raises one warning whose message never had an interpolation site.
 * It passed unchanged while a SCRIPT element name was being echoed into a
 * message and a position path, which is the "green over unreachable space"
 * failure the ecosystem audit found in thirteen repos out of thirteen.
 *
 * The gate is `test/phi/diagnostic-surface.test.ts`. Keep this one for the path
 * shape; do not read it as evidence about leaks.
 */
describe("warning positions are XPath-shaped", () => {
  it("every warning position is a path, and this fixture's values stay out of it", () => {
    const msg = parseScript(loadScriptFixture("newrx-coded-and-strength.xml"));
    expect(msg.warnings.length).toBeGreaterThan(0);
    for (const w of msg.warnings) {
      expect(w.position.path.startsWith("/")).toBe(true);
      const haystack = `${w.message} ${w.position.path}`;
      expect(haystack).not.toContain("Sampleperson");
      expect(haystack).not.toContain("Lisinopril");
      expect(haystack).not.toContain("00185010201");
    }
  });
});

describe("NewRx medication: optional parts left out", () => {
  const medication = (inner: string) =>
    newRx(
      parseScript(
        `<Message version="2017071"><Body><NewRx><MedicationPrescribed>` +
          `<DrugDescription>Synthetic Drug</DrugDescription>${inner}` +
          `</MedicationPrescribed></NewRx></Body></Message>`,
      ),
    )?.medication;

  it("reads a ProductCode with no Qualifier attribute under an empty qualifier", () => {
    expect(
      medication("<DrugCoded><ProductCode>00000000001</ProductCode></DrugCoded>")?.coded,
    ).toEqual({ productCode: { value: "00000000001", qualifier: "", system: "UNKNOWN" } });
  });

  it("leaves the quantity value out when <Quantity> has no <Value>", () => {
    expect(
      medication("<Quantity><CodeListQualifier>38</CodeListQualifier></Quantity>")?.quantity,
    ).toEqual({ codeListQualifier: "38" });
  });

  it("leaves sigText out when a bare <SigText> holds only whitespace", () => {
    const med = medication("<SigText>   </SigText>");
    expect(med).toEqual({ description: "Synthetic Drug" });
    expect(med).not.toHaveProperty("sigText");
  });
});
