/**
 * Every code registry: each key equals its code, each code carries its standard's prefix, and the
 * short keys of earlier releases still read the same code without being listed.
 */
import { describe, expect, it } from "vitest";

import {
  SCRIPT_BUILD_CODES,
  SCRIPT_FATAL_CODES,
  SCRIPT_WARNING_CODES,
} from "../../src/common/index.js";
import { withShortKeys } from "../../src/common/registry.js";
import {
  TELECOM_BUILD_CODES,
  TELECOM_FATAL_CODES,
  TELECOM_WARNING_CODES,
} from "../../src/telecom/index.js";

const REGISTRIES: readonly (readonly [string, Readonly<Record<string, string>>, string])[] = [
  ["SCRIPT_FATAL_CODES", SCRIPT_FATAL_CODES, "NCPDP_SCRIPT_"],
  ["SCRIPT_BUILD_CODES", SCRIPT_BUILD_CODES, "NCPDP_SCRIPT_BUILD_"],
  ["SCRIPT_WARNING_CODES", SCRIPT_WARNING_CODES, "NCPDP_SCRIPT_"],
  ["TELECOM_FATAL_CODES", TELECOM_FATAL_CODES, "NCPDP_TELECOM_"],
  ["TELECOM_BUILD_CODES", TELECOM_BUILD_CODES, "NCPDP_TELECOM_BUILD_"],
  ["TELECOM_WARNING_CODES", TELECOM_WARNING_CODES, "NCPDP_TELECOM_"],
];

describe.each(REGISTRIES)("%s", (_name, registry, prefix) => {
  it("lists every code under a key equal to it, with the prefix", () => {
    const entries = Object.entries(registry);
    expect(entries.length).toBeGreaterThan(0);
    for (const [key, code] of entries) {
      expect(key).toBe(code);
      expect(code.startsWith(prefix)).toBe(true);
    }
  });

  it("still reads each code under its earlier short key, which is not listed", () => {
    for (const code of Object.values(registry)) {
      const short = code.slice(prefix.length);
      expect(registry[short]).toBe(code);
      expect(Object.keys(registry)).not.toContain(short);
      expect(Object.getOwnPropertyDescriptor(registry, short)).toEqual({
        value: code,
        enumerable: false,
        writable: false,
        configurable: false,
      });
    }
  });
});

describe("the two empty-input codes", () => {
  it("carry their standard's prefix", () => {
    expect(SCRIPT_FATAL_CODES.NCPDP_SCRIPT_EMPTY_INPUT).toBe("NCPDP_SCRIPT_EMPTY_INPUT");
    expect(TELECOM_FATAL_CODES.NCPDP_TELECOM_EMPTY_INPUT).toBe("NCPDP_TELECOM_EMPTY_INPUT");
  });

  it("are still read under the short key EMPTY_INPUT", () => {
    // The short key keeps working; the code it reads is the new, prefixed one.
    expect(SCRIPT_FATAL_CODES.EMPTY_INPUT).toBe("NCPDP_SCRIPT_EMPTY_INPUT");
    expect(TELECOM_FATAL_CODES.EMPTY_INPUT).toBe("NCPDP_TELECOM_EMPTY_INPUT");
  });
});

describe("withShortKeys", () => {
  it("returns the registry it was given", () => {
    const registry = { NCPDP_EXAMPLE_A: "NCPDP_EXAMPLE_A" } as const;
    expect(withShortKeys(registry, "NCPDP_EXAMPLE_")).toBe(registry);
  });
});
