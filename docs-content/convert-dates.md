---
id: convert-dates
title: Convert a date without inventing a timezone
sidebar_label: Convert dates
description: "Decode a CCYYMMDD date field into its parts, then convert it with @cosyte/dates, with the timezone always supplied by you and never guessed."
---

# Convert a date without inventing a timezone

Parsed date fields are verbatim strings, and they stay that way. `dateValue` decodes one into a
`DateValue`: the wire string as `source`, beside the `year`, `month`, and `day` it states.

```ts runnable
import { dateValue } from "@cosyte/ncpdp/common";

const dob = dateValue("19850722"); // Date of Birth (304-C4), CCYYMMDD

dob?.year; // => 1985
dob?.month; // => 7
dob?.day; // => 22
dob?.source; // => "19850722"

dateValue("19880732"); // => undefined
dateValue("20240230"); // => undefined
dateValue("1985-07-22"); // => undefined
```

Conversions live in `@cosyte/dates`, the one place every `@cosyte` parser sends its dates. A
`DateValue` is a day-precision `DateParts` as that package defines it, so you pass it as it is:

```ts no-run it imports @cosyte/dates, which this package does not install
import { dateValue } from "@cosyte/ncpdp/common";
import { toISO, toInstant, toTemporal } from "@cosyte/dates";

const dob = dateValue("19850722");
if (dob !== undefined) {
  toISO(dob); // "1985-07-22"
  toTemporal(dob); // Temporal.PlainDate 1985-07-22
  toInstant({ ...dob, hour: 0, minute: 0 }, { offsetMinutes: 0 }); // 1985-07-22T00:00:00Z
  toInstant({ ...dob, hour: 0, minute: 0 }, { offsetMinutes: -300 }); // 1985-07-22T05:00:00Z
}
```

- **An instant needs a time of day and a zone that you state.** No form decoded here carries a UTC
  offset, and `@cosyte/dates` never reads the host machine's timezone or assumes UTC. A date of
  birth resolved in a guessed zone lands on the previous day in every negative-offset zone,
  silently, so the midnight and the offset in the call above are yours to choose.
- **One wire form is decoded, `CCYYMMDD`,** the only date form this package declares: Date of
  Service (401-D1) and Date of Birth (304-C4). Other date-bearing fields (SCRIPT `<SentTime>`,
  `<DateOfBirth>`, and `<WrittenDate>`; Telecom 443-E8 and 530-FU) are carried verbatim with no form
  stated, so `dateValue` answers `undefined` for them rather than guessing one. The fields
  themselves are unchanged and still readable.
- **A day the calendar does not have is refused, never rolled over.** `dateValue` applies the full
  4/100/400 leap rule, and `@cosyte/dates` applies it again to anything it is handed, throwing a
  coded `DatePartsError` rather than rendering `2024-02-30`, which an ISO 8601 reader reads back as
  1 March.
- **A year below 1000 is kept, then refused downstream.** `dateValue("00500101")` is year 50, as
  stated. `@cosyte/dates` accepts a year from 1000 to 9999 only, so it throws for that value rather
  than converting it.
- **The earlier conversions here are deprecated.** `toObject`, `toISO`, `toDate`, `DateParts`, and
  `ToDateOptions` still work as before and are removed in the next minor release.

Reference: [`dateValue`](./api/@cosyte/ncpdp.md#datevalue-1) and
[`DateValue`](./api/@cosyte/ncpdp.md#datevalue).

## Next

- [Read a Telecom claim](./read-a-telecom-claim.md): where Date of Service and Date of Birth come
  from.
- [Telecom foundation and B1](./spec-notes-telecom.md): the header layout that positions Date of
  Service.
