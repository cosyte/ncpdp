---
"@cosyte/ncpdp": patch
---

`parseScript` and `parseTelecom` take a new `strict: true` option that throws the first warning a lenient read would collect, as `NcpdpScriptParseError` or `NcpdpTelecomParseError` carrying that warning's code, message and position.

Without the option, or with `strict: false`, both parsers read as before. The `code` property of both parse errors is now typed as a fatal code or a warning code, since a strict parse throws with a warning's code; a `switch` over it that lists every fatal code needs a default branch.
