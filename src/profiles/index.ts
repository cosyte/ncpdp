/**
 * Public barrel for the `@cosyte/ncpdp` profile subsystem. Assembles
 * the `profiles` namespace object and re-exports the public profile API:
 * `defineNcpdpProfile`, `setDefaultProfile`, `getDefaultProfile`,
 * `partitionWarnings`, the `NcpdpProfileError` class, and the supporting types.
 *
 * Contract (mirrors x12/hl7): individual built-ins are NOT top-level named
 * exports: consumers reach them via `profiles.surescripts`, `profiles.pbm`.
 *
 * **NCPDP spans two unrelated standards**, so the registry holds one profile
 * per standard: `profiles.surescripts` (SCRIPT) and `profiles.pbm` (Telecom).
 * A profile is descriptive: it attaches to a parse result for
 * attribution (`msg.profile` / `tx.profile`) and powers `partitionWarnings`,
 * but NEVER alters the lenient parse.
 *
 * **Shipped built-ins are intentionally few.** A built-in profile ships a
 * quirk only when a committed fixture demonstrates the convention. New
 * built-ins land as the fixture corpus grows.
 *
 * @packageDocumentation
 * @module @cosyte/ncpdp/profiles
 */

export { defineNcpdpProfile, defineProfile } from "./define.js";
export { setDefaultProfile, getDefaultProfile } from "./default.js";
export { partitionWarnings } from "./apply.js";
export type { NcpdpWarningPartition } from "./apply.js";
export { PROFILE_ERROR_CODES, NcpdpProfileError } from "./errors.js";
export type { NcpdpProfileErrorCode } from "./errors.js";
export type {
  NcpdpProfile,
  NcpdpProfileDescription,
  NcpdpProfileEffect,
  NcpdpProfileQuirk,
  NcpdpProfileSpec,
  NcpdpStandard,
  NcpdpWarningCode,
} from "./types.js";

import { pbm } from "./pbm.js";
import { surescripts } from "./surescripts.js";

/**
 * Namespace object exposing the shipped built-in profiles, one per NCPDP
 * standard. Each is authored via the public `defineNcpdpProfile()` API and grounded
 * in a committed fixture that demonstrates it.
 *
 * @example
 * ```ts
 * import { parseTelecom } from "@cosyte/ncpdp/telecom";
 * import { profiles } from "@cosyte/ncpdp/profiles";
 * const tx = parseTelecom(raw, { profile: profiles.pbm });
 * tx.profile?.name; // "pbm"
 * ```
 */
export const profiles = Object.freeze({
  surescripts,
  pbm,
}) as {
  readonly surescripts: typeof surescripts;
  readonly pbm: typeof pbm;
};
