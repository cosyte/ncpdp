/**
 * Idempotent normalize, through the shared runner: serializing a parsed message in canonical form
 * (`normalize: true`) and serializing the parse of that output the same way give the same text, for
 * SCRIPT and for Telecom, over the generators `@cosyte/ncpdp/arbitraries` exports.
 *
 * The default emit is faithful, so without the option `serialize(parse(x))` is `x` itself and the
 * property would hold for any serializer at all; the faithful default has its own property below.
 */

import { idempotentNormalizeProperty } from "@cosyte/test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { scriptMessage, telecomTransmission } from "../../src/arbitraries/index.js";
import { parseScript, parseTelecom, serializeScript, serializeTelecom } from "../../src/index.js";

import { checkProperty, propertyTimeout } from "../_helpers/fuzz-config.js";

const NORMALIZE = { normalize: true } as const;

describe("normalizing is idempotent", () => {
  it(
    "SCRIPT: serializeScript(parseScript(x), { normalize: true }) is a fixed point",
    { timeout: propertyTimeout(10_000) },
    () => {
      idempotentNormalizeProperty({
        arbitrary: scriptMessage(),
        normalize: (xml) => serializeScript(parseScript(xml), NORMALIZE),
      });
    },
  );

  it(
    "Telecom: serializeTelecom(parseTelecom(x), { normalize: true }) is a fixed point",
    { timeout: propertyTimeout(10_000) },
    () => {
      idempotentNormalizeProperty({
        arbitrary: telecomTransmission(),
        normalize: (raw) => serializeTelecom(parseTelecom(raw), NORMALIZE),
      });
    },
  );
});

describe("emit is faithful by default", () => {
  it("SCRIPT: serializeScript(parseScript(x)) is x", { timeout: propertyTimeout(10_000) }, () => {
    checkProperty(
      "SCRIPT emit gives back the text read",
      fc.property(scriptMessage(), (xml) => {
        expect(serializeScript(parseScript(xml))).toBe(xml);
      }),
    );
  });

  it(
    "Telecom: serializeTelecom(parseTelecom(x)) is x",
    { timeout: propertyTimeout(10_000) },
    () => {
      checkProperty(
        "Telecom emit gives back the text read",
        fc.property(telecomTransmission(), (raw) => {
          expect(serializeTelecom(parseTelecom(raw))).toBe(raw);
        }),
      );
    },
  );
});
