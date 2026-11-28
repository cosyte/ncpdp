/**
 * Idempotent normalize, through the shared runner: serializing a parsed message and serializing
 * the parse of that output give the same text, for SCRIPT and for Telecom, over the generators
 * `@cosyte/ncpdp/arbitraries` exports.
 */

import { idempotentNormalizeProperty } from "@cosyte/test-utils";
import { describe, it } from "vitest";

import { scriptMessage, telecomTransmission } from "../../src/arbitraries/index.js";
import { parseScript, parseTelecom, serializeScript, serializeTelecom } from "../../src/index.js";

import { propertyTimeout } from "../_helpers/fuzz-config.js";

describe("normalizing is idempotent", () => {
  it(
    "SCRIPT: serializeScript(parseScript(x)) is a fixed point",
    { timeout: propertyTimeout(10_000) },
    () => {
      idempotentNormalizeProperty({
        arbitrary: scriptMessage(),
        normalize: (xml) => serializeScript(parseScript(xml)),
      });
    },
  );

  it(
    "Telecom: serializeTelecom(parseTelecom(x)) is a fixed point",
    { timeout: propertyTimeout(10_000) },
    () => {
      idempotentNormalizeProperty({
        arbitrary: telecomTransmission(),
        normalize: (raw) => serializeTelecom(parseTelecom(raw)),
      });
    },
  );
});
