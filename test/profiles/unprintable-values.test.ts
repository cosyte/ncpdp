/**
 * `defineNcpdpProfile` refuses a value it cannot print with its own error, never with the `TypeError`
 * that printing the value throws.
 */

import { describe, expect, it } from "vitest";

import {
  defineNcpdpProfile,
  NcpdpProfileError,
  type NcpdpProfileSpec,
} from "../../src/profiles/index.js";

/** Values `JSON.stringify` throws on, each with how a refusal shows it. */
const cyclic: Record<string, unknown> = {};
cyclic["self"] = cyclic;
const UNPRINTABLE: readonly (readonly [string, unknown, string])[] = [
  ["a BigInt", 1n, "[unprintable bigint]"],
  ["an object that contains itself", cyclic, "[unprintable object]"],
  [
    "an object whose conversion throws",
    {
      toJSON: (): never => {
        throw new Error("no text form");
      },
    },
    "[unprintable object]",
  ],
];

const quirk = {
  id: "sample",
  standard: "telecom",
  effect: "adds",
  summary: "A sample quirk.",
  fixture: "telecom/sample.ncpdp",
  sourceCategory: "Sample",
};

/** The error a definition throws, whatever its class. */
function thrownBy(opts: unknown): unknown {
  try {
    defineNcpdpProfile(opts as NcpdpProfileSpec);
  } catch (error) {
    return error;
  }
  return expect.unreachable("the definition was accepted");
}

function refusal(opts: unknown): NcpdpProfileError {
  const error = thrownBy(opts);
  expect(error).toBeInstanceOf(NcpdpProfileError);
  return error as NcpdpProfileError;
}

describe("a profile name that cannot be printed", () => {
  it.each(UNPRINTABLE)("refuses %s with the profile error", (_label, name, shown) => {
    const error = refusal({ name });
    expect(error.message).toBe(
      `defineNcpdpProfile: 'name' is required and must be a non-empty string. Received: ${shown}.`,
    );
    expect(error.profileName).toBeUndefined();
    expect(error.code).toBe("NCPDP_PROFILE_INVALID");
  });

  it("refuses a symbol with the profile error, and shows it as undefined", () => {
    expect(refusal({ name: Symbol("site") }).message).toBe(
      "defineNcpdpProfile: 'name' is required and must be a non-empty string. Received: undefined.",
    );
  });
});

describe("a profile name made only of spaces", () => {
  it("is refused with a message that shows the name", () => {
    const error = refusal({ name: "  " });
    expect(error.message).toBe(
      "defineNcpdpProfile: 'name' is required and must be a non-empty string. Received: \"  \".",
    );
    expect(error.profileName).toBe("  ");
  });
});

describe("any other option that cannot be printed", () => {
  it.each(UNPRINTABLE)("refuses a quirk id that is %s", (_label, value, shown) => {
    const error = refusal({ name: "site", quirks: [{ ...quirk, id: value }] });
    expect(error.message).toBe(
      `Profile 'site' quirks[0].id must be a kebab-case string (e.g. "person-code-required"). Received: ${shown}.`,
    );
    expect(error.profileName).toBe("site");
  });

  it.each(UNPRINTABLE)("refuses a quirk standard that is %s", (_label, value, shown) => {
    const error = refusal({ name: "site", quirks: [{ ...quirk, standard: value }] });
    expect(error.message).toBe(
      `Profile 'site' quirk 'sample' has invalid standard ${shown}: must be one of script / telecom.`,
    );
    expect(error.profileName).toBe("site");
  });

  it.each(UNPRINTABLE)("refuses a quirk effect that is %s", (_label, value, shown) => {
    const error = refusal({ name: "site", quirks: [{ ...quirk, effect: value }] });
    expect(error.message).toBe(
      `Profile 'site' quirk 'sample' has invalid effect ${shown}: must be one of relaxes / adds / requires.`,
    );
    expect(error.profileName).toBe("site");
  });

  it.each(UNPRINTABLE)("refuses a quirk fixture that is %s", (_label, value, shown) => {
    const error = refusal({ name: "site", quirks: [{ ...quirk, fixture: value }] });
    expect(error.message).toBe(
      `Profile 'site' quirk 'sample' must cite a 'fixture': a relative path under test/fixtures/ (e.g. "telecom/pbm-person-code.ncpdp") demonstrating the convention. No invented quirks. Received: ${shown}.`,
    );
    expect(error.profileName).toBe("site");
  });

  it.each(UNPRINTABLE)("refuses an expected warning that is %s", (_label, value, shown) => {
    const error = refusal({ name: "site", quirks: [{ ...quirk, expectedWarnings: [value] }] });
    expect(error.message).toBe(
      `Profile 'site' quirk 'sample' lists unknown expected warning ${shown}: must be a SCRIPT_WARNING_CODES or TELECOM_WARNING_CODES value.`,
    );
    expect(error.profileName).toBe("site");
  });
});
