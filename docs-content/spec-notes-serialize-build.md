---
id: spec-notes-serialize-build
title: "Spec notes: serializers, builders, and the round trip"
sidebar_label: Serializers and builders
description: "What the emit side writes for both standards: the text read by default, the canonical form on request, and the inputs the builders refuse outright."
---

# Spec notes: serializers, builders, and the round trip

These notes record exactly what the **emit** side does for both NCPDP standards (the SCRIPT XML
serializer + message builder and the Telecom FS/GS/RS serializer + transaction builder), where the
structural facts come from, and what they deliberately do **not** do. **No NCPDP-copyrighted prose is
reproduced here.** Field/segment/element labels below are our own short paraphrases; the codes and
field-number designators are factual identifiers from the NCPDP Telecommunication Standard vD.0 and
the SCRIPT Standard (paywalled), recorded against our own paraphrased names.

## What the emit side does

Closes the parse↔emit loop. Every parser already produced an immutable model; the emit side turns a
model back into wire form and lets a caller construct one from scratch:

- **`serializeScript(message, options)` / `ScriptMessage#toString()`**: a parsed SCRIPT message →
  the text it was read from; a built or copied message, or any message with `normalize: true` →
  canonical SCRIPT XML, or a typed refusal when the body is a transaction this library does not
  model (see the refusals below).
- **`buildNewRx(input)` / `buildScriptResponse(input)`**: construct a SCRIPT NewRx or a
  `<Status>`/`<Error>`/`<Verify>` response from a structured input.
- **`serializeTelecom(transaction, options)`**: a parsed Telecom transaction → the text it was read
  from; a built or copied one, or any with `normalize: true` → canonical vD.0 wire form (fixed
  header + FS/GS/RS-framed body).
- **`buildTelecomRequest(input)`**: construct a vD.0 request transaction (fixed header + segments).

This is the conservative (emit) half of Postel's Law: the serializer **never warns** on a valid model,
and the builder **refuses** a message that is invalid by construction with a typed error rather than
emitting malformed output a downstream system would reject.

## Faithful by default, canonical on request

Serializing a model a parser returned gives back the text it was read from, character for
character: `serializeScript(parseScript(xml))` is `xml` and `serializeTelecom(parseTelecom(raw))` is
`raw`, quirks included. The text rides on that model object only. A copy (a spread, a
`structuredClone`, a model rebuilt with an edited field, as a de-identifier does) and a built model
carry none, so they are written in canonical form from what they hold. Pass `{ normalize: true }` to
get the canonical form of a parsed model too.

```ts runnable
import { parseTelecom, serializeTelecom } from "@cosyte/ncpdp/telecom";

const header = "999999D0B1PCN000000010112345678901234520260629SW00000000";
const raw = `${header}AM07\x1cD2RX0000001\x1e`; // a trailing Segment Separator
const t = parseTelecom(raw);

serializeTelecom(t) === raw; // => true
serializeTelecom(t, { normalize: true }) === `${header}AM07\x1cD2RX0000001`; // => true
```

The read is **lossy** by design (only the modeled fields are surfaced), so the canonical form
reproduces the _modeled_ content, not the original bytes. Its contract is **canonical-form
idempotence**, with `n = { normalize: true }`:

- `serialize(parse(serialize(x, n)), n)` is byte-identical to `serialize(x, n)`. Once a value is in
  canonical serialized form, re-parsing and re-serializing is a no-op.
- `parse(serialize(x, n))` is structurally equal to `x` (compared by canonical form, since the model
  has no byte-offset identity to compare).

What canonicalization normalizes:

- **SCRIPT**: the declared version is emitted as the root `<Message version="…">` attribute; wrapper
  elements the parser flattens (e.g. a `<HumanPatient>`/`<NonVeterinarian>` shell) are not
  reconstructed; indentation is regular two-space. Only modeled elements are emitted, in a fixed
  document order.
- **Telecom**: fixed-header fields are re-padded (left-justified, space-padded) to their wire widths;
  segments are re-joined with single FS/GS/RS control characters. Arbitrary input whitespace or
  duplicate separators are not reproduced.

## XML escaping + the entity boundary (SCRIPT)

The serializer escapes the text-significant characters `&`, `<`, `>` in element content and
additionally `"` in attribute values. Because the loader is XXE-safe with **entity resolution
disabled**, a value carrying a raw `&`, `<`, or `>` round-trips only when it was entity-free to begin
with; the synthetic corpus is. The builder additionally **refuses** any value carrying an XML-1.0
control character (`\x00` to `\x08`, `\x0B`, `\x0C`, `\x0E` to `\x1F`), which cannot appear in a well-formed XML
1.0 document, with `NCPDP_SCRIPT_BUILD_INVALID_CHARACTER`.

## Emit refusals (invalid-by-construction, and unmodeled-by-definition)

SCRIPT (`NcpdpScriptBuildError`):

- `NCPDP_SCRIPT_BUILD_MISSING_MEDICATION`: a NewRx with no prescribed-medication description.
- `NCPDP_SCRIPT_BUILD_MISSING_RESPONSE_CODE`: a `<Status>`/`<Error>`/`<Verify>` with no `<Code>` (the
  one field the parser itself flags as required).
- `NCPDP_SCRIPT_BUILD_INVALID_CHARACTER`: any supplied value carrying an XML-illegal control char.
- `NCPDP_SCRIPT_BUILD_UNSUPPORTED_TRANSACTION`: a message whose body is a transaction this library
  does not model (`body.kind === "unsupported"`), when the canonical form is asked for. This one is
  raised by the **serializer**, not the builder, and it is the only refusal on that side: nothing
  under such a transaction is modeled, so the only canonical document emit could write is a
  well-formed, re-parseable one with the transaction body deleted. It refuses instead, on every
  publicly reachable route to the canonical form, and returns no string. A parsed message, written
  faithfully, is relayed as it was read.

The first three are the builder refusing input that is invalid by construction. The fourth is emit
refusing a model it cannot render honestly, and it applies to `serializeScript(message, options)`
and to `ScriptMessage#toString()` alike. Because `toString()` is the message object's own string
conversion, it also runs on implicit coercion, so the refusal can surface from a template literal or
a log line where the calling code contains no visible serialize call. Branch on the discriminant
first: it is public, typed, and never throws.

```ts runnable
import { parseScript, serializeScript } from "@cosyte/ncpdp/script";

const xml = '<Message version="2017071"><Body><SomeVendorExtension/></Body></Message>';
const msg = parseScript(xml);
msg.body.kind; // => "unsupported"
// The default emit relays a transaction this library does not model as it was read.
serializeScript(msg) === xml; // => true
```

```ts runnable throws
import { parseScript, serializeScript } from "@cosyte/ncpdp/script";

// A transaction this library does not model, in canonical form. No string comes
// back: the only document emit could write is one with the transaction body deleted.
serializeScript(parseScript('<Message version="2017071"><Body><RxFill/></Body></Message>'), {
  normalize: true,
});
// throws NcpdpScriptBuildError (NCPDP_SCRIPT_BUILD_UNSUPPORTED_TRANSACTION)
```

All four carry the code and the fixed sentence its frozen registry entry holds, and nothing from the
input; they are safe to log whole.

Telecom (`NcpdpTelecomBuildError`):

- `NCPDP_TELECOM_BUILD_MISSING_TRANSACTION_CODE`: no Transaction Code (103-A3); a request cannot route.
- `NCPDP_TELECOM_BUILD_MISSING_SEGMENT_ID`: a segment with no Segment Identification (111-AM) code.
- `NCPDP_TELECOM_BUILD_INVALID_SEGMENT_ID`: a Segment Identification code that is not exactly 2
  characters.
- `NCPDP_TELECOM_BUILD_INVALID_FIELD_ID`: a data field whose id is not a 2-character identifier.
- `NCPDP_TELECOM_BUILD_EMBEDDED_CONTROL_CHARACTER`: an FS/GS/RS control char inside supplied data,
  which would corrupt the framing.
- `NCPDP_TELECOM_BUILD_FIELD_TOO_LONG`: a fixed-width header field longer than its wire width.

## Wire layout reproduced (Telecom)

- **Request**: the 56-byte fixed Transaction Header (BIN 101-A1, Version/Release 102-A2, Transaction
  Code 103-A3, Processor Control Number 104-A4, transaction count 109-A9, Service Provider ID Qualifier
  202-B2, Service Provider ID 201-B1, Date of Service 401-D1, Software/Certification ID 110-AK)
  immediately followed by the framed body. Each segment is `AM<id>` then FS-joined `<fieldId><value>`
  tokens; segments are RS-joined. A model carrying transmission-level segments writes them first,
  then a Group Separator, then the transaction's segments; one without them writes the transaction's
  segments straight after the header.
- **Response**: the fixed Response Transaction Header region, a Group Separator introducing the
  transaction, then the RS-framed response segments. A model carrying transmission-level segments
  writes a Segment Separator and those segments ahead of that Group Separator. A parsed segment that
  lacked its `AM` field (a tolerated quirk) re-emits without a leading `AM`, faithfully round-tripping
  that shape.
- **Which bytes.** Every segment is written from `segments`; `transmissionSegments` says only how
  many of them go ahead of the Group Separator. A consumer that rewrites `segments` (a de-identifier,
  say) gets its own bytes back, never a stale transmission-level copy riding along on the model.

## What the emit side deliberately does not do

These boundaries are listed with the rest in [Limitations and non-goals](./limitations.md).

## Next

- [Telecom foundation and B1](./spec-notes-telecom.md): the wire layout this serializer reproduces.
- [Structured SIG decode](./spec-notes-structured-sig.md): the recognized component names emit writes
  each slot under.
- [Troubleshooting](./troubleshooting.md): the parse-side warning and fatal codes,
  which are a different set from the refusals above.
- [Build and serialize messages](./build-and-serialize-messages.md): the builders and serializers as
  a how-to, with runnable samples.
