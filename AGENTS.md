# AGENTS.md

`@cosyte/ncpdp` is our TypeScript parser, serializer, and builder for the two NCPDP standards:
Telecom pharmacy claims and their responses (`@cosyte/ncpdp/telecom`) and SCRIPT XML ePrescribing
(`@cosyte/ncpdp/script`), with shared vocabulary in `@cosyte/ncpdp/common`. It is published on npm
under MIT.

## Build and test

Use Node.js 22.22.2 or later (the floor `@cosyte/process` sets for the dev tools; the package itself
runs on any Node 22) and the pnpm that `packageManager` in `package.json` pins.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

## The gate

Run these from the repository root before you push, with the pnpm that `packageManager` pins first
on PATH: a newer major refuses the frozen install, and the tests spawn a bare `pnpm`. The list is
what CI runs, in CI's order: the `verify` job first, then the repository's own jobs.

```sh
# verify (Node 22, 24 and 26, on Linux, Windows and macOS)
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm format:check
pnpm phi-scan
pnpm test
pnpm test:coverage
pnpm build
pnpm attw
# documents
pnpm check:readme
pnpm check:claude-card
pnpm check:catalog
pnpm check:process
pnpm check:docs-content
pnpm check:docs-reference
# examples (after pnpm build)
pnpm examples
pnpm phi-scan examples/README.md examples/*.ts
# release-dry-run (after pnpm build)
pnpm publish --dry-run --no-git-checks --ignore-scripts
npm pack --dry-run --ignore-scripts
# test-selection, no-emdash, no-internal-refs
pnpm check:test-selection
pnpm check:no-emdash
pnpm check:no-internal-refs
# local only: no CI job runs this
pnpm check:changeset-bumps
```

`verify` also loads `dist/` once as ESM and once as CJS. Locally the publish dry run refuses once
the current version is on npm; in CI it passes. Run `pnpm check:no-emdash` after `git add`: it
reads tracked files only.

## Rules

- Synthetic data only. Real patient data never enters this repository: not in a fixture, a test, a
  log, an issue, or a commit. `pnpm phi-scan` runs on every commit.
- A change to anything in the npm tarball (`src/`, `README.md`, or a `package.json` field npm
  shows) carries a patch changeset (`pnpm changeset`); `.changeset/README.md` says how to write it.
  A change to tests, `docs-content/`, scripts or CI carries none.
- Explanation of how something works belongs in `docs-content/`, not in this file or `CLAUDE.md`.
- No em or en dashes anywhere, commit messages included.

`CLAUDE.md` holds the rules that bind changes here and the failure behind each.

## Contributing

Contributions follow the organization's
[contributing guide](https://github.com/cosyte/.github/blob/main/CONTRIBUTING.md): a branch, a pull
request with a conventional title, and green checks before it merges.
