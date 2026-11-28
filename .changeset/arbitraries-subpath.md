---
"@cosyte/ncpdp": patch
---

A new subpath, `@cosyte/ncpdp/arbitraries`, exports `fast-check` generators of synthetic SCRIPT messages and Telecom transmissions, and of hostile input for each, for property tests of code that reads them.

`scriptMessage` and `telecomTransmission` produce messages the parsers read with no warning; `scriptHostileInput` and `telecomHostileInput` mix free text, near-misses and framing characters. `fast-check` is an optional peer dependency (`^4.0.0`): install it to use the subpath. The root entry and the other subpaths do not load it.
