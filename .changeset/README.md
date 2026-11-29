# Changesets

This folder is managed by [Changesets](https://github.com/changesets/changesets). Changesets drives
the **version bump**, the **changelog** and the **publish** for `@cosyte/ncpdp`. `config.json` names
a `changelog` generator, so the release writes its own version heading into `CHANGELOG.md` and
**your changeset summary is the entry a reader sees there**. Write it for a consumer, and do not
hand-edit `CHANGELOG.md`: everything above its
`Released before this file was generated` heading is generated output.

Two shapes to avoid in a summary, both measured on real releases:

- **No ATX heading at the start of a line.** Continuation lines are indented by exactly two spaces,
  which is the content column of the entry's own bullet, so a `##` line becomes a real heading
  nested inside the release section, permanently, once published. Use an inline code span instead.
- **Keep the opening sentence under the release-notes cap**, because it becomes the release bullet
  and the notes gate refuses rather than trims.

Add a changeset for a change to anything in the npm tarball: `src/`, `README.md`, or a
`package.json` field npm shows. A change to tests, `docs-content/`, scripts or CI gets none, and an
empty changeset (`changeset add --empty`) is never written.

```bash
pnpm changeset
```

## Which bump to pick

**Below 1.0, every release is a patch.** Every changeset declares `patch`, whatever it carries: a
fix, an addition, a removal or a break. A breaking or narrowing change does not move the minor. It
ships as a patch whose changeset states the change and what a caller must edit, and the summary is
the entry a consumer reads in `CHANGELOG.md`.

The rule is about the **published surface**, which means the values and types exported from
`@cosyte/ncpdp`, `@cosyte/ncpdp/script`, `@cosyte/ncpdp/telecom`, `@cosyte/ncpdp/common` and
`@cosyte/ncpdp/profiles`, and the behaviour a consumer sees when they call into it.

What the summary has to say depends on what a consumer of the last published version could observe:

- **An export removed or renamed; a parse, emit, warning or refusal that now accepts or returns
  less; a value that used to come back and now does not; a warning or error code renamed or
  removed.** A caller must act on this. Say what changed, then add a paragraph that opens
  `What a caller must change:` and says what to edit. It does not matter whether the change is an
  improvement.
- **An export added, a new warning or error code, or behaviour a caller gains without changing
  anything.** Say what a consumer can now do. No marker.
- **A fix a consumer can observe.** Say what the fix is. No marker.

A change that needs nothing from callers carries no marker at all: never write
`What a caller must change: nothing.` A marker on every entry would bury the ones that matter.

```md
---
"@cosyte/ncpdp": patch
---

The warning code `NCPDP_EXAMPLE_OLD` is now `NCPDP_EXAMPLE_NEW`, the name the docs use.

What a caller must change: replace `NCPDP_EXAMPLE_OLD` with `NCPDP_EXAMPLE_NEW`.
```

Because a break ships in a patch, a caret range does not protect a consumer, which is why the
statement of the change and of what to edit is not optional.

`pnpm check:changeset-bumps` (run locally; no CI job runs it) enforces three things. Every
changeset names `@cosyte/ncpdp` and no other package. Every changeset declares `patch`: `minor`,
`major` and `none` are refused, and so is a file whose frontmatter it cannot read. The one exception
is a release approved off the patch line, named by its changeset file, its bump and the version it
moves from in `APPROVED_BUMPS` in `scripts/changeset-bumps.ts`; any other file, bump or version is
refused as before. And the marker,
outside a fenced code block: `What a caller must change:` opens its own paragraph and has text after
it that is not "nothing", the older label `What to do:` is refused, and a summary whose first word
is `Breaking` or `Narrowing` (in any case, behind any bold, italic, heading, quote or list marker)
must carry the marker. It reads only the words you chose: it cannot tell that a summary without the
marker describes a break, so writing it is still yours.

## When the honest answer is `major`

**Do not put `major` in a changeset.** The checker refuses it, deliberately. This package is
released as part of a coordinated batch of `@cosyte/*` libraries that are moving to the same
version together, and a `major` here takes this one package off that number on its own.

So when a change genuinely breaks a consumer, the bump stays `patch`. Say it in the summary, in the
terms a consumer needs (what is gone, what it affected, what to do instead), and mark the change as
a **break candidate** for whoever is sequencing the release. What is not allowed is the break going
unsaid.

## The published surface is recorded, and the record has to move with you

`release/public-api.json` and `release/public-api-<entry>.json` hold every exported value and type
of the six entry points, with each one's printed type and members, read from the built
declarations. `pnpm test` compares them against a fresh build, so adding, removing, renaming or
changing the shape of an export reds until you run `pnpm build`, then `pnpm api-surface --write`
and `pnpm api-surface --entry <name> --write` for each subpath that moved (`script`, `telecom`,
`common`, `profiles`, `arbitraries`), and commit the
result in the same change. That diff is the shortest honest answer to "does a changeset need to
say what a caller must do": if an export left the record or was renamed, it does.

(The org-wide version ladder lives outside this repository. This file states only the rule this
repository applies, so that the rule and the check that enforces it cannot drift apart.)
