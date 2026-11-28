# @cosyte/ncpdp

Our public, MIT-licensed TypeScript parser, serializer, and builder for NCPDP Telecom pharmacy
claims (`@cosyte/ncpdp/telecom`) and SCRIPT XML ePrescribing (`@cosyte/ncpdp/script`), with shared
vocabulary in `/common`. Lenient on parse, with stable warning codes; spec-clean on emit.

@AGENTS.md

## Gate

The gate is under `## The gate` in `AGENTS.md`, in CI's order. Run all of it before you push.

## Hazard

Telecom claims and SCRIPT prescriptions carry patient data, so a warning, a fixture or a log line
can leak it. A field read at the wrong offset, or a reject or DUR alert lost on the way, becomes the
wrong drug, dose or payment at a pharmacy counter.

## Rules

- Diagnostic factories take no value parameter, and nothing a sender chose reaches a message, a
  `position` or an unbounded model field: five slots leaked wire values, an NDC and an Rx number
  among them (#43).
- Surface every transaction, compound ingredient, COB row, reject and DUR alert; a count mismatch
  warns, and an emit that cannot carry everything refuses with a typed build error: the serializer
  once dropped every Telecom transaction after the first (#77).
- A wire-code label or name list ships with its public source beside it, or not at all, and never
  from memory or the purchased NCPDP guides: 32 code meanings shipped unsourced and most were
  withdrawn (#74, #75).
- State the decoded version set only in `docs-content/conformance.md`: a sweep went green over three
  pages that restated it (#78).
- Prove a `scripts/phi-scan.ts` change red on a violator under `src/`, `test/` or `scripts/`, and
  keep a target enumerated but never read a refusal (exit 2): the scan once printed OK over files it
  never opened (#38, #72). Synthetic tokens go in `scripts/phi-allow-list.txt`.
- The gates are `@cosyte/script-utils` bins: `pnpm attw` runs `cosyte-attw` (`scripts/attw.ts`),
  never the bare `attw` CLI (it exits 0 on a tarball with no types, #52); `cosyte-internal-refs`
  reads `src/` string literals, which once carried "this phase" into consumers' logs (#124).
- `release.yml` keeps all four grants (`actions: read`, `contents: write`, `id-token: write`,
  `pull-requests: write`) and no `environment:` key: one grant short, GitHub refused every
  Release at startup for months (#80, #81).
- Never rename a required job or move a step out of one: the ruleset requires each by name, and a
  step outside a required job gates nothing (#37, #58).
- Below 1.0 every release is a patch; a break ships as a patch whose changeset states the change and
  what a caller must do (2026-11-07). Never hand-edit `CHANGELOG.md`: the summary is the entry.
- No internal identifier (an item id, a defect name, a plan stage) in a changeset: it ships in the
  tarball, and one in the first sentence refuses the release after the version PR merges (#65).
