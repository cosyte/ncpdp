/**
 * The text a parser read, kept on the model it returned so that the serializer can give it back.
 *
 * Emit is faithful by default: serializing a model that `parseScript` or `parseTelecom` returned
 * writes the text that was read, character for character, and only an explicit `normalize: true`
 * writes the canonical form. The text rides on the returned model itself, under a registered
 * symbol, as a property that is not enumerable, so:
 *
 * - a copy of the model (a spread, `structuredClone`, a model rebuilt with an edited field) does
 *   not carry it, and serializes in canonical form from what the copy holds;
 * - `Object.keys`, `JSON.stringify` and deep equality do not see it, so a parsed model compares
 *   equal to a built one with the same content;
 * - a model parsed through one entry point (the package root) serializes faithfully through
 *   another (a subpath), or through the other module format, because `Symbol.for` returns the same
 *   symbol in every copy of this module.
 *
 * Nothing here reaches a diagnostic: the text is only ever returned by a serializer.
 */

/** The registered symbol the read text is kept under. */
const SOURCE: unique symbol = Symbol.for("@cosyte/ncpdp/source");

/**
 * Attach `text` to `model` as its read text. Call it before the model is frozen.
 *
 * @param model - A model a parser is about to return, not yet frozen.
 * @param text - The text the parser read it from.
 * @returns `model` itself.
 *
 * @example
 * ```ts
 * Object.freeze(recordSource({ kind: "request" }, raw));
 * ```
 */
export function recordSource<T extends object>(model: T, text: string): T {
  Object.defineProperty(model, SOURCE, {
    value: text,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return model;
}

/**
 * The text a parser read `model` from, or `undefined` for a model no parser returned (one a
 * builder made, or a copy).
 *
 * @param model - A model handed to a serializer.
 * @returns The read text, or `undefined`.
 *
 * @example
 * ```ts
 * sourceOf(parseTelecom(raw)) === raw; // true
 * ```
 */
export function sourceOf(model: object): string | undefined {
  const text: unknown = Object.getOwnPropertyDescriptor(model, SOURCE)?.value;
  return typeof text === "string" ? text : undefined;
}
