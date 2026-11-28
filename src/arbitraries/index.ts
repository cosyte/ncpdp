/**
 * `@cosyte/ncpdp/arbitraries`: `fast-check` generators of NCPDP input, for property tests of code
 * that reads SCRIPT XML or Telecom claims.
 *
 * Every generator returns raw text, as the parsers take it, built only from invented values. The
 * well-formed generators produce messages the parsers read with no warning; the hostile ones mix
 * free text, near-misses and framing characters to drive a parser across the line between a
 * warning and a fatal error.
 *
 * This is the only entry point that imports `fast-check`, an optional peer dependency: install it
 * to use this subpath, and nothing else in the package loads it.
 *
 * @packageDocumentation
 * @module @cosyte/ncpdp/arbitraries
 */

import fc from "fast-check";

/** Field Separator (0x1C), between the fields of a Telecom segment. */
const FS = "\x1c";
/** Group Separator (0x1D), before each Telecom transaction. */
const GS = "\x1d";
/** Segment Separator (0x1E), between Telecom segments. */
const RS = "\x1e";

/** The SCRIPT versions the well-formed generator stamps: both are modeled, so neither warns. */
const SCRIPT_VERSIONS = ["2017071", "2023011"] as const;

/** The SCRIPT response elements, each carrying a `<Code>`. */
const SCRIPT_RESPONSES = ["Status", "Error", "Verify"] as const;

/**
 * Well-formed SCRIPT messages: a NewRx with a synthetic message id and drug description, or a
 * `<Status>`, `<Error>` or `<Verify>` response with a code and the id it relates to. Each parses
 * with no warning.
 *
 * @returns An arbitrary of SCRIPT XML text.
 *
 * @example
 * ```ts no-run needs fast-check installed beside the package
 * import fc from "fast-check";
 * import { scriptMessage } from "@cosyte/ncpdp/arbitraries";
 * import { parseScript } from "@cosyte/ncpdp";
 * fc.assert(fc.property(scriptMessage(), (xml) => parseScript(xml).warnings.length === 0));
 * ```
 */
export function scriptMessage(): fc.Arbitrary<string> {
  const id = fc.stringMatching(/^SYNTH-[0-9]{4}$/);
  const newRx = fc
    .tuple(fc.constantFrom(...SCRIPT_VERSIONS), id, fc.integer({ min: 1, max: 999 }))
    .map(
      ([version, messageId, strength]) =>
        `<Message version="${version}"><Header><MessageID>${messageId}</MessageID></Header>` +
        `<Body><NewRx><MedicationPrescribed><DrugDescription>Synthetic ${String(strength)} MG` +
        `</DrugDescription></MedicationPrescribed></NewRx></Body></Message>`,
    );
  const response = fc
    .tuple(
      fc.constantFrom(...SCRIPT_VERSIONS),
      fc.constantFrom(...SCRIPT_RESPONSES),
      fc.stringMatching(/^[0-9]{3}$/),
      id,
    )
    .map(
      ([version, kind, code, relatesTo]) =>
        `<Message version="${version}"><Header><RelatesToMessageID>${relatesTo}` +
        `</RelatesToMessageID></Header><Body><${kind}><Code>${code}</Code></${kind}></Body>` +
        `</Message>`,
    );
  return fc.oneof(newRx, response);
}

/**
 * Hostile SCRIPT input: free text, and message skeletons stamped with an unmodeled, pre-XML or
 * missing version, and a NewRx or a `<Status>` with no code. A lenient parser reads each
 * one with warnings or refuses it with a fatal error, and never throws anything else.
 *
 * @returns An arbitrary of text that may or may not be SCRIPT XML.
 *
 * @example
 * ```ts no-run needs fast-check installed beside the package
 * import { scriptHostileInput } from "@cosyte/ncpdp/arbitraries";
 * const input = scriptHostileInput();
 * ```
 */
export function scriptHostileInput(): fc.Arbitrary<string> {
  const version = fc.constantFrom("2099001", "10.6", "");
  const transaction = fc.constantFrom("NewRx", "Status");
  const skeleton = fc
    .tuple(version, transaction)
    .map(([v, t]) => `<Message version="${v}"><Body><${t}/></Body></Message>`);
  return fc.oneof(fc.string(), skeleton);
}

/**
 * The fixed 56-character vD.0 request header, from invented values: BIN, version, transaction
 * code, PCN, transaction count, provider qualifier and id, date of service, and software id, each
 * at its full width.
 */
function telecomHeader(transactionCode: string): string {
  return `999999D0${transactionCode}PCN00000001011234567890     20260629SW00000000`;
}

/**
 * Well-formed Telecom vD.0 request transmissions: a B1, B2 or B3 header, a Patient segment at
 * transmission level, and one transaction with a Claim segment carrying a synthetic prescription
 * number, product id and quantity. Each parses with no warning.
 *
 * @returns An arbitrary of Telecom transmission text, framed with FS, GS and RS.
 *
 * @example
 * ```ts no-run needs fast-check installed beside the package
 * import fc from "fast-check";
 * import { telecomTransmission } from "@cosyte/ncpdp/arbitraries";
 * import { parseTelecom } from "@cosyte/ncpdp";
 * fc.assert(fc.property(telecomTransmission(), (raw) => parseTelecom(raw).warnings.length === 0));
 * ```
 */
export function telecomTransmission(): fc.Arbitrary<string> {
  return fc
    .tuple(
      fc.constantFrom("B1", "B2", "B3"),
      fc.stringMatching(/^[0-9]{9}$/),
      fc.stringMatching(/^[0-9]{11}$/),
      fc.integer({ min: 1, max: 99_999 }),
    )
    .map(
      ([transactionCode, rxNumber, productId, quantity]) =>
        telecomHeader(transactionCode) +
        RS +
        ["AM01", "C419800101", "C51"].join(FS) +
        GS +
        ["AM07", "EM1", `D2${rxNumber}`, "E103", `D7${productId}`, `E7${String(quantity)}`].join(
          FS,
        ),
    );
}

/**
 * Hostile Telecom input: free text, framing characters in any order, and a valid header followed
 * by a garbled body. A lenient parser reads each one with warnings or refuses it with a fatal
 * error, and never throws anything else.
 *
 * @returns An arbitrary of text that may or may not be a Telecom transmission.
 *
 * @example
 * ```ts no-run needs fast-check installed beside the package
 * import { telecomHostileInput } from "@cosyte/ncpdp/arbitraries";
 * const input = telecomHostileInput();
 * ```
 */
export function telecomHostileInput(): fc.Arbitrary<string> {
  const soup = fc.string({
    unit: fc.oneof(fc.constantFrom(FS, GS, RS), fc.string()),
  });
  return fc.oneof(
    fc.string(),
    soup,
    soup.map((body) => telecomHeader("B1") + RS + body),
  );
}
