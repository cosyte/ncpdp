/**
 * The short keys a code registry carried before its keys were made equal to their values, kept
 * for one minor release as deprecated aliases. `SCRIPT_FATAL_CODES.NOT_XML` was the old key for
 * `"NCPDP_SCRIPT_NOT_XML"`; the key is now `NCPDP_SCRIPT_NOT_XML`, and the short one still reads
 * the same code until it is removed.
 *
 * Each short key is the full key with the registry's prefix taken off. It is not enumerable, so
 * `Object.keys`, `Object.values` and `Object.entries` list each code once, under its full key.
 *
 * @deprecated Exported only to type the short keys, and removed with them in the next minor
 *   release. Read a registry's full keys instead.
 *
 * @example
 * ```ts
 * import { SCRIPT_FATAL_CODES } from "@cosyte/ncpdp/common";
 * SCRIPT_FATAL_CODES.NCPDP_SCRIPT_NOT_XML; // "NCPDP_SCRIPT_NOT_XML"
 * ```
 */
export type DeprecatedShortKeys<T extends Readonly<Record<string, string>>, P extends string> = {
  /**
   * @deprecated Use the full key, which equals its code. The short key is removed in the next
   * minor release.
   */
  readonly [K in keyof T as K extends `${P}${infer Short}` ? Short : never]: T[K];
};

/**
 * Add to `registry`, in place, a non-enumerable short key for every key that starts with
 * `prefix`, each reading the same code as the full key. Internal: the registries call it once,
 * where they are declared.
 *
 * @param registry - A code registry whose keys equal their values.
 * @param prefix - The prefix every key in `registry` carries.
 * @returns `registry` itself, typed with its deprecated short keys.
 *
 * @example
 * ```ts
 * const CODES = withShortKeys({ NCPDP_EXAMPLE_A: "NCPDP_EXAMPLE_A" } as const, "NCPDP_EXAMPLE_");
 * CODES.A; // "NCPDP_EXAMPLE_A"
 * ```
 */
export function withShortKeys<T extends Readonly<Record<string, string>>, P extends string>(
  registry: T,
  prefix: P,
): T & DeprecatedShortKeys<T, P> {
  for (const [key, code] of Object.entries(registry)) {
    Object.defineProperty(registry, key.slice(prefix.length), {
      value: code,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }
  return registry as T & DeprecatedShortKeys<T, P>;
}
