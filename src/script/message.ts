import { deepFreeze } from "../common/freeze.js";
import { recordSource } from "../common/source.js";
import type { NcpdpScriptWarning } from "../common/warnings.js";
import type { NcpdpProfile } from "../profiles/types.js";
import type { ScriptHeader } from "./header.js";
import type { LifecycleRequest, LifecycleResponse } from "./lifecycle.js";
import type { NewRx } from "./newrx.js";
import {
  dispositionOf,
  type ErrorBody,
  type ResponseBody,
  type ResponseDisposition,
  type StatusBody,
  type VerifyBody,
} from "./response.js";
import { serializeScript } from "./serialize.js";

/**
 * A SCRIPT transaction body this parser recognizes but does not model. The raw
 * transaction name is surfaced so a consumer can branch, without the parser
 * pretending to understand it.
 *
 * A message carrying one of these **cannot be serialized**: nothing under the
 * transaction was modeled, so emit refuses rather than writing a document with
 * the transaction body deleted. `body.kind === "unsupported"` is the public,
 * non-throwing way to test for that before you emit.
 */
export interface UnsupportedBody {
  readonly kind: "unsupported";
  /**
   * The SCRIPT transaction element name (e.g. `RxRenewalRequest`), present only
   * when the element the sender used is one of
   * {@link "./versions".SCRIPT_TRANSACTION_NAMES}.
   *
   * It is **absent** for any other element name, and that is deliberate rather
   * than a gap. A `<Body>` child name is chosen by the sender, so echoing it
   * onto the model would hand every downstream package an unbounded, wire-derived
   * string to build its own diagnostics out of. When it is absent, the warning's
   * position and the document itself are how you find the element.
   */
  readonly transaction?: string;
}

/** The parsed body of a SCRIPT message. */
export type ScriptBody =
  NewRx | ResponseBody | LifecycleRequest | LifecycleResponse | UnsupportedBody;

/**
 * The text the next {@link ScriptMessage} was read from, set by {@link parsedScriptMessage} for
 * the one constructor call it makes and cleared by that call. Construction is synchronous, so no
 * other message can be built in between.
 */
let pendingSource: string | undefined;

/**
 * Construct the {@link ScriptMessage} `parseScript` returns, carrying the text it was read from so
 * that serializing it gives that text back. Internal: a message built with `new ScriptMessage`
 * carries no read text and serializes in canonical form.
 *
 * @param init - What the constructor takes.
 * @param source - The text the message was read from.
 * @returns The frozen message.
 *
 * @example
 * ```ts
 * parsedScriptMessage({ header, body, warnings }, xml);
 * ```
 */
export function parsedScriptMessage(
  init: ConstructorParameters<typeof ScriptMessage>[0],
  source: string,
): ScriptMessage {
  pendingSource = source;
  try {
    return new ScriptMessage(init);
  } finally {
    pendingSource = undefined;
  }
}

/**
 * An immutable parsed SCRIPT message: routing header, the typed body, and any
 * non-fatal warnings raised while parsing. Construct via
 * {@link "./parse".parseScript}: instances are deeply frozen.
 *
 * @example
 * ```ts
 * const msg = parseScript(xml);
 * msg.header.messageId;
 * msg.asNewRx()?.medication?.description;
 * ```
 */
export class ScriptMessage {
  /** Routing/correlation header fields. */
  readonly header: ScriptHeader;
  /** The typed transaction body. */
  readonly body: ScriptBody;
  /** Non-fatal warnings, in the order raised. */
  readonly warnings: readonly NcpdpScriptWarning[];
  /**
   * The trading-partner profile in effect for this parse: either passed
   * explicitly via `parseScript`'s `options.profile` or resolved from the
   * process-scoped default. Present only when a profile applied; attribution
   * only (profiles never alter the parse).
   */
  readonly profile?: NcpdpProfile;

  /**
   * @param init - Pre-extracted header, body, warnings, and optional profile.
   */
  constructor(init: {
    header: ScriptHeader;
    body: ScriptBody;
    warnings: readonly NcpdpScriptWarning[];
    profile?: NcpdpProfile;
  }) {
    this.header = deepFreeze(init.header);
    this.body = deepFreeze(init.body);
    this.warnings = Object.freeze(init.warnings.slice());
    if (init.profile !== undefined) this.profile = init.profile;
    if (pendingSource !== undefined) recordSource(this, pendingSource);
    Object.freeze(this);
  }

  /**
   * The {@link NewRx} body when this message is a NewRx, else `undefined`.
   *
   * @returns The NewRx body, or `undefined`.
   *
   * @example
   * ```ts
   * const rx = parseScript(xml).asNewRx();
   * rx?.medication?.description;
   * ```
   */
  asNewRx(): NewRx | undefined {
    return this.body.kind === "NewRx" ? this.body : undefined;
  }

  /**
   * The {@link StatusBody} when this message is a `<Status>` response, else
   * `undefined`.
   *
   * @returns The Status body, or `undefined`.
   *
   * @example
   * ```ts
   * parseScript(xml).asStatus()?.code;
   * ```
   */
  asStatus(): StatusBody | undefined {
    return this.body.kind === "Status" ? this.body : undefined;
  }

  /**
   * The {@link ErrorBody} when this message is an `<Error>` response, else
   * `undefined`.
   *
   * @returns The Error body, or `undefined`.
   *
   * @example
   * ```ts
   * parseScript(xml).asError()?.code;
   * ```
   */
  asError(): ErrorBody | undefined {
    return this.body.kind === "Error" ? this.body : undefined;
  }

  /**
   * The {@link VerifyBody} when this message is a `<Verify>` response, else
   * `undefined`.
   *
   * @returns The Verify body, or `undefined`.
   *
   * @example
   * ```ts
   * parseScript(xml).asVerify()?.code;
   * ```
   */
  asVerify(): VerifyBody | undefined {
    return this.body.kind === "Verify" ? this.body : undefined;
  }

  /**
   * The {@link LifecycleRequest} body when this message is a renewal/change/cancel
   * **request** (`RxRenewalRequest`/`RxChangeRequest`/`CancelRx`), else `undefined`.
   *
   * @returns The lifecycle request body, or `undefined`.
   *
   * @example
   * ```ts
   * parseScript(xml).asLifecycleRequest()?.medicationPrescribed?.description;
   * ```
   */
  asLifecycleRequest(): LifecycleRequest | undefined {
    switch (this.body.kind) {
      case "RxRenewalRequest":
      case "RxChangeRequest":
      case "CancelRx":
        return this.body;
      case "RxRenewalResponse":
      case "RxChangeResponse":
      case "CancelRxResponse":
      case "NewRx":
      case "Status":
      case "Error":
      case "Verify":
      case "unsupported":
        return undefined;
    }
  }

  /**
   * The {@link LifecycleResponse} body when this message is a renewal/change/cancel
   * **response** (`RxRenewalResponse`/`RxChangeResponse`/`CancelRxResponse`), else
   * `undefined`.
   *
   * @returns The lifecycle response body, or `undefined`.
   *
   * @example
   * ```ts
   * parseScript(xml).asLifecycleResponse()?.outcome; // "approved" | "denied" | …
   * ```
   */
  asLifecycleResponse(): LifecycleResponse | undefined {
    switch (this.body.kind) {
      case "RxRenewalResponse":
      case "RxChangeResponse":
      case "CancelRxResponse":
        return this.body;
      case "RxRenewalRequest":
      case "RxChangeRequest":
      case "CancelRx":
      case "NewRx":
      case "Status":
      case "Error":
      case "Verify":
      case "unsupported":
        return undefined;
    }
  }

  /**
   * The disposition of this message when it is a response transaction
   * (`<Status>`/`<Error>`/`<Verify>`), else `undefined`. Derived only from the
   * body kind: an `<Error>` is **always** `"error"` and is never read as a
   * success.
   *
   * @returns The {@link ResponseDisposition}, or `undefined` for a request /
   *   unsupported transaction.
   *
   * @example
   * ```ts
   * parseScript(xml).disposition; // "success" | "error" | "verify" | undefined
   * ```
   */
  get disposition(): ResponseDisposition | undefined {
    switch (this.body.kind) {
      case "Status":
      case "Error":
      case "Verify":
        return dispositionOf(this.body.kind);
      case "NewRx":
      case "RxRenewalRequest":
      case "RxChangeRequest":
      case "CancelRx":
      case "RxRenewalResponse":
      case "RxChangeResponse":
      case "CancelRxResponse":
      case "unsupported":
        return undefined;
    }
  }

  /**
   * The identifier of the message this one answers (`<RelatesToMessageID>`), or
   * `undefined`. The correlation key that ties a response back to its request.
   *
   * @returns The correlated message id, or `undefined`.
   *
   * @example
   * ```ts
   * parseScript(responseXml).correlatesTo; // the request's MessageID
   * ```
   */
  get correlatesTo(): string | undefined {
    return this.header.relatesToMessageId;
  }

  /**
   * Serialize this message to NCPDP SCRIPT XML. Equivalent to
   * {@link "./serialize".serializeScript} with no options: a message
   * `parseScript` returned gives back the text it was read from, and any other
   * message is written in canonical form from its modeled fields.
   *
   * Because this is the object's own string conversion, it also runs on implicit
   * coercion (a template literal, string concatenation, a log line). When the
   * canonical form is written and the body is a transaction this library does not
   * model it **throws** rather than returning a document with the transaction
   * body deleted, so check `message.body.kind !== "unsupported"` before coercing a
   * message you built or copied.
   *
   * @returns The SCRIPT XML string.
   * @throws {NcpdpScriptBuildError} with
   *   {@link "../common/errors".SCRIPT_BUILD_CODES.NCPDP_SCRIPT_BUILD_UNSUPPORTED_TRANSACTION} when
   *   the canonical form is written and `body.kind` is `"unsupported"`. No string is returned.
   *
   * @example
   * ```ts
   * parseScript(raw).toString() === raw; // true: what was read
   * ```
   */
  toString(): string {
    return serializeScript(this);
  }
}
