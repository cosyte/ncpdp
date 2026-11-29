import { sourceOf } from "../common/source.js";
import { NcpdpTelecomBuildError, TELECOM_BUILD_CODES } from "./errors.js";
import { D0_HEADER_FIELDS, type TelecomHeader } from "./header.js";
import type { TelecomTransaction } from "./parse.js";
import { RESPONSE_HEADER_FIELDS, type TelecomResponseHeader } from "./response-header.js";
import {
  FIELD_SEPARATOR,
  GROUP_SEPARATOR,
  SEGMENT_SEPARATOR,
  type TelecomSegment,
} from "./tokenize.js";

/**
 * Render a single positional, fixed-width header field: the value left-justified
 * and space-padded to its wire width. A value that already fits is emitted as-is;
 * one longer than the width is truncated (the {@link "./builder".buildTelecomRequest}
 * entry point refuses over-long values up front, so truncation here is only a last
 * line of defence on a hand-built model).
 */
function padField(value: string, length: number): string {
  return value.padEnd(length).slice(0, length);
}

/** Serialize the fixed 56-byte D.0 request Transaction Header. */
function serializeRequestHeader(header: TelecomHeader): string {
  return D0_HEADER_FIELDS.map(([name, , length]) => padField(header[name], length)).join("");
}

/** Serialize the fixed D.0 Response Transaction Header region. */
function serializeResponseHeader(header: TelecomResponseHeader): string {
  return RESPONSE_HEADER_FIELDS.map(([name, , length]) => padField(header[name], length)).join("");
}

/**
 * Serialize one segment to its FS-framed wire form: the Segment Identification
 * (`AM<id>`) followed by each field's `id + value`, joined by the Field Separator.
 * A segment whose id is empty (a parsed segment that lacked an `AM` field) emits
 * its fields without a leading `AM`, faithfully round-tripping that quirk.
 */
function serializeSegment(segment: TelecomSegment): string {
  const tokens: string[] = [];
  if (segment.segmentId !== "") tokens.push(`AM${segment.segmentId}`);
  for (const field of segment.fields) tokens.push(`${field.id}${field.value}`);
  return tokens.join(FIELD_SEPARATOR);
}

/** Join the transaction's segments into the RS-framed body of one transaction. */
function serializeBody(segments: readonly TelecomSegment[]): string {
  return segments.map(serializeSegment).join(SEGMENT_SEPARATOR);
}

/**
 * Options for {@link serializeTelecom}. Every field is optional, and
 * `serializeTelecom(t)` is the faithful emit.
 */
export interface TelecomSerializeOptions {
  /**
   * Write the canonical form even for a model {@link "./parse".parseTelecom}
   * returned, in place of the text it was read from: header fields re-padded to
   * their fixed widths and segments re-joined with single FS/GS/RS control
   * characters. Defaults to `false`.
   */
  readonly normalize?: boolean;
}

/**
 * Serialize a {@link TelecomTransaction} to NCPDP Telecommunication vD.0 wire form.
 * It never warns.
 *
 * **Faithful by default.** A model {@link "./parse".parseTelecom} returned
 * serializes to the text it was read from, character for character: a quirky
 * header, a doubled separator, a trailing byte, an F6 transmission this reader
 * does not decode, and every transaction of a multi-transaction transmission all
 * come back as they arrived. Only that very object does: a copy of it, or a model
 * rebuilt with an edited field (a de-identifier's output, say), carries no read
 * text and is written in canonical form from what it holds, as is a model from
 * {@link "./builder".buildTelecomRequest}.
 *
 * **Canonical form**, for any other model or with `normalize: true`: header
 * fields re-padded to their fixed widths and segments re-joined with single
 * FS/GS/RS control characters. Canonical emit is idempotent: with
 * `n = { normalize: true }`, `serialize(parse(serialize(t, n)), n)` equals
 * `serialize(t, n)`.
 *
 * A request emits the 56-byte fixed header immediately followed by the framed
 * body; a response emits the fixed response header, a Group Separator, then the
 * RS-framed segment body.
 *
 * **Transmission-level segments go back in front of the Group Separator.** When
 * the model carries `transmissionSegments`, the first that many entries of
 * `segments` are written as the transmission level, then a Group Separator, then
 * the rest as the transaction (on a response, the transmission level is
 * introduced by a Segment Separator after the header). The bytes always come from
 * `segments`; `transmissionSegments` says only where the Group Separator goes, so
 * a consumer that rewrites `segments` (a de-identifier, say) is never undone by a
 * stale copy of the transmission level riding along on the model.
 *
 * **Canonical emit is one transaction per transmission, and says so.** The
 * reader decodes every group-separated transaction a message carries, but
 * multi-transaction canonical emit is not built: rather than write the first
 * transaction and silently drop the rest, a model carrying more than one decoded
 * transaction is **refused** with `NCPDP_TELECOM_BUILD_MULTI_TRANSACTION_EMIT`
 * whenever the canonical form is written. Serialize one transaction at a time
 * (each `transactions[n]` carries its own segments) if you need canonical output
 * for a later transaction.
 *
 * @param transaction - A transmission from `parseTelecom` or `buildTelecomRequest`.
 * @param options - Optional {@link TelecomSerializeOptions}.
 * @returns The wire string: the text read, or the canonical form.
 * @throws {NcpdpTelecomBuildError} when the canonical form is written for a model
 *   carrying more than one decoded transaction, which it cannot express without
 *   dropping data.
 *
 * @example
 * ```ts
 * import { parseTelecom, serializeTelecom } from "@cosyte/ncpdp/telecom";
 * serializeTelecom(parseTelecom(raw)) === raw; // true: what was read
 * serializeTelecom(parseTelecom(raw), { normalize: true }); // the canonical form
 * ```
 */
export function serializeTelecom(
  transaction: TelecomTransaction,
  options: TelecomSerializeOptions = {},
): string {
  if (options.normalize !== true) {
    const source = sourceOf(transaction);
    if (source !== undefined) return source;
  }
  if (transaction.transactions.length > 1) {
    throw new NcpdpTelecomBuildError(
      TELECOM_BUILD_CODES.NCPDP_TELECOM_BUILD_MULTI_TRANSACTION_EMIT,
    );
  }
  const shared = transaction.transmissionSegments.length;
  const segments = transaction.segments;
  const body =
    shared === 0
      ? serializeBody(segments)
      : serializeBody(segments.slice(0, shared)) +
        GROUP_SEPARATOR +
        serializeBody(segments.slice(shared));
  if (transaction.kind === "response" && transaction.responseHeader !== undefined) {
    const lead = shared === 0 ? GROUP_SEPARATOR : SEGMENT_SEPARATOR;
    return serializeResponseHeader(transaction.responseHeader) + lead + body;
  }
  return serializeRequestHeader(transaction.header) + body;
}
