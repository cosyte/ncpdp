---
"@cosyte/ncpdp": patch
---

`parseTelecom` now accepts any `Uint8Array` as input, a `Buffer` included, and decodes only the bytes the view covers; `NcpdpProfileError` now carries a stable `code`, `NCPDP_PROFILE_INVALID`, from the new `PROFILE_ERROR_CODES` registry.

Before, `parseTelecom` was typed `string | Buffer` and decoded bytes with `Buffer`'s own `toString`, so a plain `Uint8Array` was read as a list of numbers. `parseTelecom` and `parseScript` now default their options to `{}`, and the README now names the one piece of module-level state, the default profile `setDefaultProfile` registers.
