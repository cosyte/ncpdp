<a href="https://cosyte.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://cosyte.com/tile/cosyte-lockup-tile-on-dark-1200x300.png">
    <img alt="The Cosyte logo on its own white ground: the icon beside the word Cosyte." src="https://cosyte.com/tile/cosyte-lockup-tile-on-light-1200x300.png">
  </picture>
</a>

# @cosyte/ncpdp

> Read a vendor-quirky Telecom pharmacy claim or SCRIPT ePrescription in one line, without buying the standard.

[![npm version](https://img.shields.io/npm/v/@cosyte/ncpdp.svg)](https://www.npmjs.com/package/@cosyte/ncpdp)
[![CI](https://img.shields.io/github/actions/workflow/status/cosyte/ncpdp/ci.yml?branch=main&label=CI)](https://github.com/cosyte/ncpdp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://github.com/cosyte/ncpdp/blob/main/LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen.svg)](https://nodejs.org)

NCPDP parser, serializer, and builder for Node.js and TypeScript: SCRIPT ePrescribing and Telecom
pharmacy claims, lenient on parse, with builders that write spec-clean messages.

- [Why this exists](#why-this-exists)
- [Status](#status)
- [Install](#install)
- [Usage](#usage)
- [API](#api)
- [Compatibility](#compatibility)
- [Documentation](#documentation)
- [Support](#support)
- [Security](#security)
- [Contributing](#contributing)
- [License](#license)

## Why this exists

NCPDP is two structurally unrelated standards under one brand: SCRIPT, an XML ePrescribing format,
and the Telecommunication Standard, a control-character-framed pharmacy claim format. The
Implementation Guides for both are purchased products, so the usual route for a Node team is to
hand-roll a reader against a guide somebody had to buy: an element walk over
[`fast-xml-parser`](https://github.com/NaturalIntelligence/fast-xml-parser) for SCRIPT, a
`String.split` on the FS/GS/RS separators plus hard-cut byte offsets for Telecom. That works until
real input arrives, and then a vendor quirk is an exception thrown in the middle of a dispense, an
off-by-one offset is a wrong field, and a currency amount parsed with `parseFloat` is a wrong paid
amount. This package is the other choice: a lenient reader that turns quirks into positioned
warnings instead of failures, builders that refuse a message that is invalid by construction instead
of writing it, a serializer that writes the modeled content back in canonical form, and quantities
and money handled string-wise so binary floating point can never corrupt a value.

## Status

**The 0.1 line.** The public API is settled and stable enough to depend on. While the version is below `1.0.0`,
every release is a patch. A breaking or narrowing change to an exported function, the shape of its
arguments, a model field it returns, or a stable warning code ships as a patch whose changelog entry
states the change and what a caller must do, so pin the exact version and read the entry before you
raise it. Renaming a warning code is a breaking change and is released that way.

Two public surfaces are still moving, and both are additive views rather than the parse itself:

- **The structured SIG view** (`medication.sig`). Explicitly lossy and explicitly labeled: the
  free-text `sigText` is always authoritative and is never overwritten, and a structured component
  decodes only where a published field label grounds its element name. That grounded-name list can
  lose a name when its grounding is re-examined, which moves a component from `coded` to `absent`.
- **The wire-code label tables** (`known` on a reject, DUR, or reason code). A label ships only where
  a public artifact establishes it, so most codes come back as the bare wire code with
  `known: false`. Labels are added when an artifact is found, and never guessed.

Everything else on both wire formats is settled. What the package does and does not decode is
stated once, in the [conformance statement](https://github.com/cosyte/ncpdp/blob/main/docs-content/conformance.md).

## Install

```bash
pnpm add --save-exact @cosyte/ncpdp
```

Use the exact version. Below 1.0 a breaking change can ship in a patch, so a caret range such as
`^0.1.0` does not protect you from one. `pnpm add @cosyte/ncpdp` writes that caret range.

Node.js 22 or later, tested on 22, 24, and 26 (`engines.node` is `>=22.0.0`). The package is
ESM (`"type": "module"`) and ships a CommonJS build beside it, so `import` and `require` both resolve
through the same `exports` map. TypeScript types resolve under `node16` and under legacy `node10`.

### Dependencies

The package has no runtime dependency: both sides use the Node standard library only. SCRIPT XML is
read by our own reader, which strips namespace prefixes, resolves no entity and refuses any
`<!DOCTYPE>` or `<!ENTITY>` declaration (the XXE boundary). It reads every document the way the
`fast-xml-parser` setup it replaced did, held to it by a differential test, and a large text value
such as a base64 attachment costs its own bytes and no more. No runtime dependency is added without
review.

## Usage

Both examples below are complete programs. Each was run against this package, and the block beneath
it is the output it printed, verbatim. Every patient, prescriber, member, and product value in them
is synthetic.

### Emit and read a Telecom billing claim

```js
import { buildTelecomRequest, serializeTelecom, parseTelecom, claim } from "@cosyte/ncpdp/telecom";

// Emit a spec-clean Telecom B1 billing claim. Every value below is synthetic.
const wire = serializeTelecom(
  buildTelecomRequest({
    header: { transactionCode: "B1", binNumber: "999999", dateOfService: "20260115" },
    segments: [
      { segmentId: "04", fields: [{ id: "C2", value: "SYNTHCARD09" }] },
      {
        segmentId: "07",
        fields: [
          { id: "D2", value: "RX0000001" },
          { id: "E1", value: "03" },
          { id: "D7", value: "99999999999" },
          { id: "E7", value: "30000" },
          { id: "D5", value: "30" },
        ],
      },
    ],
  }),
);

// Read it back. A vendor quirk becomes a positioned warning here, never a throw.
const t = parseTelecom(wire);
const c = claim(t);

console.log(t.kind, t.header.transactionCode, t.warnings.length);
const cardholderId = c?.cardholderId; // "SYNTHCARD09", synthetic
const rxNumber = c?.prescriptionReferenceNumber; // "RX0000001", synthetic
console.log(cardholderId?.length, rxNumber?.length);
console.log(c?.product?.qualifier);
console.log(c?.quantityDispensed?.source, c?.quantityDispensed?.impliedDecimal);
```

```text
request B1 0
11 9
03
30000 30.000
```

Note the last line. Quantity Dispensed carries an implied three-place decimal, and the verbatim
source is kept beside the scaled value, which is produced string-wise rather than through a float.

### Read a SCRIPT NewRx

```js
import { parseScript, newRx } from "@cosyte/ncpdp/script";

// A minimal SCRIPT NewRx. Every value below is synthetic.
const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Message xmlns="http://www.ncpdp.org/schema/SCRIPT" version="2017071">
  <Header><MessageID>SYNTH-MSG-0001</MessageID></Header>
  <Body><NewRx>
    <Patient><HumanPatient>
      <Name><LastName>Testpatient</LastName><FirstName>Avery</FirstName></Name>
      <DateOfBirth><Date>1990-04-12</Date></DateOfBirth>
    </HumanPatient></Patient>
    <MedicationPrescribed>
      <DrugDescription>Amoxicillin 500 MG Oral Capsule</DrugDescription>
      <DrugCoded><ProductCode Qualifier="ND">99999999999</ProductCode></DrugCoded>
      <Sig><SigText>Take 1 capsule by mouth three times daily for 10 days.</SigText></Sig>
    </MedicationPrescribed>
  </NewRx></Body>
</Message>`;

const msg = parseScript(xml);
const rx = newRx(msg); // the NewRx body, or undefined for another transaction

console.log(msg.header.messageId, msg.warnings.length);
const lastName = rx?.patient?.name?.lastName; // "Testpatient", synthetic
const dateOfBirth = rx?.patient?.dateOfBirth; // "1990-04-12", synthetic
const sigText = rx?.medication?.sig?.sigText; // "Take 1 capsule by mouth three times daily for 10 days.", synthetic
console.log(lastName?.length, dateOfBirth?.length);
console.log(rx?.medication?.coded?.productCode?.system, sigText?.length);
```

```text
SYNTH-MSG-0001 0
11 10
NDC 54
```

More tasks, each with its own worked example, are in the how-to guides, starting with
[read a PBM response](https://github.com/cosyte/ncpdp/blob/main/docs-content/read-a-pbm-response.md)
and [build and serialize messages](https://github.com/cosyte/ncpdp/blob/main/docs-content/build-and-serialize-messages.md).

## API

Six code entry points, plus `@cosyte/ncpdp/package.json` for tooling that reads the manifest:

| import                      | what it carries                                                                                                                                                                                                                                 |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@cosyte/ncpdp`             | `VERSION` and every export of `script`, `telecom`, `common`, and `profiles`                                                                                                                                                                     |
| `@cosyte/ncpdp/script`      | SCRIPT: `parseScript`, `newRx`, the response spine (`status` / `error` / `verify`), the lifecycle readers (`rxRenewalResponse` / `rxChangeResponse` / `cancelRxResponse`, `approvalOf`), `serializeScript`, `buildNewRx`, `buildScriptResponse` |
| `@cosyte/ncpdp/telecom`     | Telecom: `parseTelecom`, `claim`, `adjudication`, `compound`, `cobOtherPayments`, `responseCob`, `requestDur`, `priorAuthorization`, `serializeTelecom`, `buildTelecomRequest`                                                                  |
| `@cosyte/ncpdp/common`      | shared vocabulary: `ndcValue`, `decimalValue`, position helpers, and the warning and fatal code constants both formats share                                                                                                                    |
| `@cosyte/ncpdp/profiles`    | `defineNcpdpProfile`, `partitionWarnings`, and the built-in `profiles.surescripts` and `profiles.pbm`                                                                                                                                           |
| `@cosyte/ncpdp/arbitraries` | `fast-check` generators for property tests: `scriptMessage`, `scriptHostileInput`, `telecomTransmission`, `telecomHostileInput`. It needs `fast-check`, an optional peer dependency, and the root does not load it                              |

Signatures, return types, and per-field notes are on every public export as JSDoc, so an editor
shows them inline. The caveats that bite, and that no signature can show you, are these:

- **A reject always wins.** A response disposition is a total function over the Transaction
  Response Status and the reject codes together. If any reject is present the disposition is
  `"rejected"` even when the status field claims paid, and the contradiction is surfaced rather
  than resolved. A consumer is never told a rejected claim was paid. An unrecognized status reads
  `"unknown"`, never paid.
- **A denial is never an approval.** A lifecycle outcome is read only from the response's own
  choice element. An unrecognized or absent outcome reads `"unknown"`, and a malformed response
  carrying more than one outcome resolves denial-first. On an `approvedWithChanges`, read
  `medicationPrescribed`: that is the changed medication, and it is the one to dispense.
- **An `Error` is never a success.** A SCRIPT `disposition` is derived only from the response body
  kind, and where a malformed message carries more than one response body the most conservative
  one wins. Codes and descriptions are surfaced verbatim; no code-to-meaning table ships.
- **Money and quantity are never floats.** Every amount carries an implied two-place decimal and an
  optional zoned-decimal overpunch sign, and quantity an implied three-place decimal. Both are
  applied string-wise with the verbatim source kept beside the result. Anything unexpected is
  preserved with `isValid: false` and no interpreted value rather than guessed at.
- **Nothing is silently dropped.** Unknown segments, unknown fields, and malformed tokens are
  preserved verbatim and warned. Each decoded transaction sits at its own index with its own
  segments, byte offset, and warnings, and a malformed later transaction costs only itself. Every compound ingredient, every coordination-of-benefits money row, and every returned
  DUR alert is surfaced, never merged or truncated; a declared count that disagrees with the
  decoded count raises a warning and drops nothing. A declared transaction count is reported, never
  enforced.
- **Prior authorization is presence, not adjudication.** It reports that the segment was submitted
  and echoes the type and number. It never decides whether an authorization is valid or honored.
- **The structured SIG is additive and lossy.** `sigText` stays the source of truth and is never
  reconciled against the structured view; where the two disagree, both are surfaced as-is. Every
  component is tagged `coded`, `derived`, or `absent`, an absent one is never inferred from the free
  text, and an ambiguous dose reads `absent` rather than being guessed.
- **Emit is canonical form, not byte identity.** The read is lossy, so emit reproduces the modeled
  content: `serialize(parse(serialize(x)))` is byte-identical to `serialize(x)` and
  `parse(serialize(x))` is structurally equal to `x`. The builders refuse a message that is invalid
  by construction with a typed error rather than emitting something malformed, and the offending
  value is never echoed in the error. Serializing a SCRIPT transaction the package does not model
  throws rather than writing a document with the body deleted: test `body.kind` first and relay the
  original bytes.
- **Only structural corruption throws.** Empty input, non-XML, a missing message root, a pre-XML
  legacy version, absent framing bytes, and an unsupported version stamp are typed fatal errors.
  Everything else is a warning with a stable code and a position.

### Dates and times

Every date-bearing field on a parsed model is, and stays, the **verbatim string** that arrived on
the wire. Nothing below rewrites one. The conversions are **opt-in**: you reach for them when you
want a date as parts, as ISO-8601, or as an instant, and until you do, `header.dateOfService` and
`claim.dateOfBirth` are exactly the characters the sender sent.

`dateValue` decodes a wire string into a value; `toObject`, `toISO`, and `toDate` read that value.
The three names are the same in every `@cosyte/*` parser.

```ts
import { dateValue, toObject, toISO, toDate } from "@cosyte/ncpdp";

const dos = dateValue(t.header.dateOfService); // "20260629"

toObject(dos); // { year: 2026, month: 6, day: 29 }: month is 1 to 12, never 0 to 11
toISO(dos); // "2026-06-29": truncated to the precision stated, nothing appended
toDate(dos); // undefined: see the timezone rule below
toDate(dos, { assumeOffsetMinutes: 0 }); // 2026-06-29T00:00:00.000Z
toDate(dos, { assumeOffsetMinutes: -300 }); // 2026-06-29T05:00:00.000Z
```

**One wire form is decoded: `CCYYMMDD`.** It is the only date form this package declares, on Date
of Service (401-D1) in the Transaction Header and on Date of Birth (304-C4) in the Patient segment.
Every other date-bearing or time-bearing field is carried verbatim with no form stated for it: the
SCRIPT `<SentTime>`, `<DateOfBirth>`, and `<WrittenDate>` values, and the Telecom Other Payer Date
(443-E8) and Previous Date Of Fill (530-FU) values. `dateValue` answers `undefined` for those
rather than guessing a form, because the documents that would settle them are purchased products
this package does not redistribute or cite, and a date decoded from a guess is a wrong answer that
nothing throws to announce. The fields themselves are untouched and still readable.

**A day the calendar does not have is refused, never rolled over.** `dateValue("20240230")` is
`undefined`, and so is a `DateValue` you build or spread yourself carrying those same components:
the conversions apply the same 4/100/400 leap rule the decoder applies, so both routes answer alike
for the same eight digits. Nothing here renders `"2024-02-30"`, which every ISO-8601 reader reads
back as 1 March, and `toDate` never returns a day in the following month.

**`toDate` never guesses a zone.** No form decoded here carries a UTC offset, so the zone is never
determinate on its own: with no `assumeOffsetMinutes` you get `undefined`, and **the host machine's
timezone is never read and UTC is never assumed**. Supply the offset (an explicit `0` means "treat
this naive value as UTC") or get nothing back. That refusal is the point: a date of birth resolved
to a guessed zone lands on the previous day in every negative-offset zone, and it does it silently.

`toObject` returns only the components the value stated, so `Object.keys()` recovers its precision.
Deleting `offsetMinutes` leaves an object `Temporal.PlainDate.from` and luxon's
`DateTime.fromObject` accept as-is. Neither library is a dependency here; this package stays
zero-runtime-dependency apart from its XML parser.

#### Using two `@cosyte` parsers in one file

The three names are deliberately identical across the suite, so importing two parsers into one
module means aliasing or namespacing them:

```ts
import { toISO as ncpdpToISO, dateValue } from "@cosyte/ncpdp";
import { toISO as hl7ToISO, parseDtm } from "@cosyte/hl7";

ncpdpToISO(dateValue(c.dateOfBirth)); // c: the Telecom claim view
hl7ToISO(parseDtm(dtm)); // dtm: an HL7 v2 timestamp string

// or namespace them instead
import * as ncpdp from "@cosyte/ncpdp";
```

## Compatibility

**Standard versions.** Which version of each standard is decoded, which stamp is recognized without
being decoded, the public section that adopts each one, and the date that adoption ends, are stated
once and only once, in the [conformance statement](https://github.com/cosyte/ncpdp/blob/main/docs-content/conformance.md). They are
deliberately not restated here, because a second copy is a copy that goes stale.

**Vendor quirks.** Trading-partner and companion-guide differences are handled through the profile
system: `defineNcpdpProfile()` plus the built-in `profiles.surescripts` for SCRIPT and `profiles.pbm` for
Telecom, both authored through that same public API and grounded in real tolerance fixtures rather
than in a guess. Attach one with
`parseScript(xml, { profile })` or `parseTelecom(raw, { profile })`. Profiles are **descriptive**:
they attach attribution and power warning partitioning, and output with a profile attached is
byte-identical to output without one. A profile never alters the parse.

**Named gaps, rather than silence.** Electronic Prescribing of Controlled Substances is out of
scope and belongs in a separate package: it needs DEA-regulated signature verification and a
different certification posture. Parsing and emitting are whole-message only, with no streaming
mode. The SCRIPT builder emits the SIG it is given and generates none from structure, and the
structured SIG decode does not read arbitrary natural-language directions. Most wire-code labels do
not ship, because no public artifact establishes them. No third party has tested this package, and
there is no differential corpus against a reference implementation; the
[conformance statement](https://github.com/cosyte/ncpdp/blob/main/docs-content/conformance.md) says what stands in for both, and
[the limitations page](https://github.com/cosyte/ncpdp/blob/main/docs-content/limitations.md) is the full do-not-over-trust list.

## Documentation

The full reference lives at [docs.cosyte.com/ncpdp](https://docs.cosyte.com/ncpdp), built from this
repository's [`docs-content/`](https://github.com/cosyte/ncpdp/tree/main/docs-content). Start with these pages:

- [Quickstart](https://github.com/cosyte/ncpdp/blob/main/docs-content/quickstart.md): read a SCRIPT NewRx and a Telecom B1
  claim end to end, and see what throws and what is only a warning.
- [Bill a claim and read the answer](https://github.com/cosyte/ncpdp/blob/main/docs-content/bill-a-claim-and-read-the-answer.md):
  a tutorial that builds a Telecom claim and reads a paid and a rejected answer.
- [Diagnostic codes](https://github.com/cosyte/ncpdp/blob/main/docs-content/diagnostic-codes.md): every fatal, warning, and
  build code, with what the reader or builder did.
- [Conformance statement](https://github.com/cosyte/ncpdp/blob/main/docs-content/conformance.md): what each wire format decodes,
  the public section that adopts it, when that adoption ends, and who has tested it.
- [Troubleshooting](https://github.com/cosyte/ncpdp/blob/main/docs-content/troubleshooting.md): what to do when a parse throws,
  a field reads undefined, or an emit is refused.
- [Limitations and non-goals](https://github.com/cosyte/ncpdp/blob/main/docs-content/limitations.md): the full do-not-over-trust list.

## Support

Bug reports go on the [issue tracker](https://github.com/cosyte/ncpdp/issues), with a minimal reproduction built from synthetic
data only. Questions and ideas go to [Discussions](https://github.com/cosyte/.github/discussions),
which covers every Cosyte repository. The organization's
[support page](https://github.com/cosyte/.github/blob/main/SUPPORT.md) lists both.

Need an NCPDP integration built, or hosted and run for you? See our
[integration services](https://cosyte.com/integration-services).

## Security

Report a vulnerability privately, through this repository's
[private vulnerability reporting](https://github.com/cosyte/ncpdp/security/advisories/new) or by email to
[security@cosyte.com](mailto:security@cosyte.com), as the
[security policy](https://github.com/cosyte/.github/blob/main/SECURITY.md) describes. Never report one
in a public issue, and never include real patient data.

### PHI and safety

A pharmacy transaction carries PHI, and this library is built on the assumption that yours does.

**Logging.** The library logs nothing. There is no `console` call in library code, and its own
diagnostics are safe to log whole: a warning or error message comes from a frozen registry keyed by
code, and the factories that build one take a position and nothing else, so there is no
interpolation site a document can reach. A warning's `message` is byte-identical to the registry
entry for its `code`, and a test asserts exactly that. Position is an XPath for SCRIPT and a byte
offset plus a two-character field id for Telecom, and its parts come only from names this library
recognizes, never from a name a sender chose.

**Retention.** Nothing from a message is retained. There is no cache and no history, and the frozen
model returned is the only thing that outlives the call. The one piece of module-level state is the
default profile that `setDefaultProfile` registers, which a parse with no `profile` option attaches
to its result; it holds a profile, never message data.

**Writing to disk.** Nothing is written, and nothing is fetched. The library opens no file and no
socket at any point, and the code lists it ships are bundled snapshots compiled into the package
rather than a runtime download.

**The parsed model is not safe to log.** Field values, drug codes, descriptions, and identifiers are
exactly as sensitive as the claim or prescription they came from: that is what you asked the parser
for. What is guaranteed is that the library's own structural identifiers stay bounded, so a
downstream package building diagnostics out of them cannot be handed unbounded wire bytes:
`segment.segmentId` is always two characters or empty however the transaction was made, `field.id`
is at most two, and an unmodeled SCRIPT transaction is named only from a closed vocabulary.

**What the consuming application still owns.** Everything outside the call: transport and
encryption, authentication, access control and audit, retention and disposal, de-identification
before analytics, and its own logging. If you log the parsed model, you have logged PHI. The SCRIPT
loader refuses any input carrying a `<!DOCTYPE>` or `<!ENTITY>` declaration and resolves no
entities, so there is no external-entity or billion-laughs vector, but no parser can make an
untrusted document safe to store.

## Contributing

**External pull requests.** The repository is public and MIT-licensed, and it takes pull requests
on the same terms as any other change. The organization's
[contributing guide](https://github.com/cosyte/.github/blob/main/CONTRIBUTING.md) and
[code of conduct](https://github.com/cosyte/.github/blob/main/CODE_OF_CONDUCT.md) apply here, and
this section adds what is specific to this repository.

**What a contribution must clear before merge.** A pull request has to go green on the required
status checks on `main`. Locally that is:

```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm run check && pnpm run build
```

Lint runs at `--max-warnings=0` and coverage is gated per directory at 90 percent. Two gates check
the text as well as the code: no em or en dash in any tracked file or in the pull request title, body
or commit messages, and no internal project identifier on a published surface. A change that alters
behavior also needs a changeset. Every changeset is a patch below `1.0.0`, and one that renames a
stable warning code or otherwise breaks or narrows the API states the change and what a caller must
do.

## License

MIT. Copyright (c) 2026 Cosyte LLC. Full text: [LICENSE](https://github.com/cosyte/ncpdp/blob/main/LICENSE).

### Trademarks

`@cosyte/ncpdp` is an independent open-source project. Cosyte is not affiliated with, endorsed by,
or sponsored by any company named in this repository or its documentation. Surescripts appears as
the name of a built-in profile, because a profile cannot record whose trading-partner conventions
it accommodates without naming them. See [TRADEMARKS.md](https://github.com/cosyte/ncpdp/blob/main/TRADEMARKS.md).
