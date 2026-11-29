/**
 * Error taxonomy for the `@cosyte/ncpdp` profile subsystem.
 *
 * `NcpdpProfileError` is thrown by `defineNcpdpProfile()` when a profile definition
 * is structurally invalid: a bad/missing name, an unknown option key, a bad
 * `standard`, or a quirk that breaks the fixture rule or the quirk shape (missing `fixture`,
 * unknown `effect`, an `expectedWarnings` code outside the combined registry).
 * It is a definition-time error (developer mistake), distinct from the runtime
 * `NcpdpScriptParseError` / `NcpdpTelecomParseError` thrown on corrupt input.
 */

/**
 * The stable code every {@link NcpdpProfileError} carries, in a frozen registry whose keys equal
 * their values. A profile definition that `defineNcpdpProfile()` refuses is the one case today, so the
 * set holds one code; it may grow, so branch on `code` with a default.
 *
 * @example
 * ```ts
 * import { PROFILE_ERROR_CODES } from "@cosyte/ncpdp/profiles";
 * PROFILE_ERROR_CODES.NCPDP_PROFILE_INVALID; // "NCPDP_PROFILE_INVALID"
 * ```
 */
export const PROFILE_ERROR_CODES = Object.freeze({
  NCPDP_PROFILE_INVALID: "NCPDP_PROFILE_INVALID",
} as const);

/** A code from {@link PROFILE_ERROR_CODES}. */
export type NcpdpProfileErrorCode = (typeof PROFILE_ERROR_CODES)[keyof typeof PROFILE_ERROR_CODES];

/**
 * Thrown by `defineNcpdpProfile()` and profile-validation code when a profile
 * definition is structurally invalid. Carries the offending profile name (when
 * known) so consumers can pinpoint which definition failed.
 *
 * @example
 * ```ts
 * import { defineNcpdpProfile, NcpdpProfileError } from "@cosyte/ncpdp/profiles";
 * try {
 *   defineNcpdpProfile({ name: "" });
 * } catch (err) {
 *   if (err instanceof NcpdpProfileError) {
 *     err.code; // "NCPDP_PROFILE_INVALID"
 *   }
 * }
 * ```
 */
export class NcpdpProfileError extends Error {
  /** Stable, machine-readable code, from {@link PROFILE_ERROR_CODES}. */
  public readonly code: NcpdpProfileErrorCode = PROFILE_ERROR_CODES.NCPDP_PROFILE_INVALID;
  public readonly profileName: string | undefined;

  /**
   * Construct a new `NcpdpProfileError`. `profileName` is optional so the name
   * validator can throw before a usable name is available.
   *
   * @internal
   */
  public constructor(message: string, profileName?: string) {
    super(message);
    this.name = "NcpdpProfileError";
    this.profileName = profileName;
  }
}
