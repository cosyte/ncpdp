# @cosyte/ncpdp/arbitraries

`@cosyte/ncpdp/arbitraries`: `fast-check` generators of NCPDP input, for property tests of code
that reads SCRIPT XML or Telecom claims.

Every generator returns raw text, as the parsers take it, built only from invented values. The
well-formed generators produce messages the parsers read with no warning; the hostile ones mix
free text, near-misses and framing characters to drive a parser across the line between a
warning and a fatal error.

This is the only entry point that imports `fast-check`, an optional peer dependency: install it
to use this subpath, and nothing else in the package loads it.

## Functions

### scriptHostileInput()

> **scriptHostileInput**(): `Arbitrary`\<`string`\>

Hostile SCRIPT input: free text, and message skeletons stamped with an unmodeled, pre-XML or
missing version, and a NewRx or a `<Status>` with no code. A lenient parser reads each
one with warnings or refuses it with a fatal error, and never throws anything else.

#### Returns

`Arbitrary`\<`string`\>

An arbitrary of text that may or may not be SCRIPT XML.

#### Example

```ts no-run needs fast-check installed beside the package
import { scriptHostileInput } from "@cosyte/ncpdp/arbitraries";
const input = scriptHostileInput();
```

***

### scriptMessage()

> **scriptMessage**(): `Arbitrary`\<`string`\>

Well-formed SCRIPT messages: a NewRx with a synthetic message id and drug description, or a
`<Status>`, `<Error>` or `<Verify>` response with a code and the id it relates to. Each parses
with no warning.

#### Returns

`Arbitrary`\<`string`\>

An arbitrary of SCRIPT XML text.

#### Example

```ts no-run needs fast-check installed beside the package
import fc from "fast-check";
import { scriptMessage } from "@cosyte/ncpdp/arbitraries";
import { parseScript } from "@cosyte/ncpdp";
fc.assert(fc.property(scriptMessage(), (xml) => parseScript(xml).warnings.length === 0));
```

***

### telecomHostileInput()

> **telecomHostileInput**(): `Arbitrary`\<`string`\>

Hostile Telecom input: free text, framing characters in any order, and a valid header followed
by a garbled body. A lenient parser reads each one with warnings or refuses it with a fatal
error, and never throws anything else.

#### Returns

`Arbitrary`\<`string`\>

An arbitrary of text that may or may not be a Telecom transmission.

#### Example

```ts no-run needs fast-check installed beside the package
import { telecomHostileInput } from "@cosyte/ncpdp/arbitraries";
const input = telecomHostileInput();
```

***

### telecomTransmission()

> **telecomTransmission**(): `Arbitrary`\<`string`\>

Well-formed Telecom vD.0 request transmissions: a B1, B2 or B3 header, a Patient segment at
transmission level, and one transaction with a Claim segment carrying a synthetic prescription
number, product id and quantity. Each parses with no warning.

#### Returns

`Arbitrary`\<`string`\>

An arbitrary of Telecom transmission text, framed with FS, GS and RS.

#### Example

```ts no-run needs fast-check installed beside the package
import fc from "fast-check";
import { telecomTransmission } from "@cosyte/ncpdp/arbitraries";
import { parseTelecom } from "@cosyte/ncpdp";
fc.assert(fc.property(telecomTransmission(), (raw) => parseTelecom(raw).warnings.length === 0));
```
