# Contributing to Paste to Markdown

Thanks for your interest in improving Paste to Markdown. This project is a
local-first browser app for converting pasted rich HTML and related clipboard
content into clean Markdown.

Focused contributions are especially welcome around:

- conversion quality and Markdown output correctness
- accessibility and keyboard interactions
- documentation improvements
- UI polish and usability
- test coverage
- browser-specific edge cases

## Local Setup

Workspace development requires Node.js `>=24.15.0`, as declared in the root
`package.json`. Use the Node 24 release selected by `.nvmrc`; CI also selects
Node through that file. This requirement covers the private web app's tooling
and building, testing, and maintaining the core package. Standalone core consumer
compatibility is documented separately in the [core package README](packages/core/README.md#runtime-compatibility).

```bash
nvm use
corepack enable
pnpm install
pnpm dev
```

Use `pnpm install` for normal local setup. Keep the workspace lockfile in sync
when dependency changes are intentional.

### Security dependency updates

From the workspace root, run `pnpm -r why <package>` to trace the affected
dependency paths. Read each immediate parent's `package.json` at its resolved
version to find the declared range. Compare those ranges and the versions in
`pnpm-lock.yaml` with the advisory's affected and patched versions.

- Use a lockfile-only update when the existing ranges allow a patched
  resolution on every affected path. In [PR #117], `semver` resolutions at
  `7.7.4` moved to the already-resolved `7.8.6`. For example,
  `@commitlint/is-ignored` already allowed both through `^7.6.0`.
- Raise a direct dependency's minimum when the new range must exclude
  vulnerable releases of that dependency or require a newer parent for a
  transitive fix. The old caret ranges already allowed [PR #117]'s upgrades.
  Raising the minimums to `^10.17.0` for `eslint` and `^8.77.0` for both
  `@typescript-eslint/eslint-plugin` and `@typescript-eslint/parser` excluded
  the older tooling versions. A higher parent minimum rules out an unsafe
  child version only when the dependency declarations on every affected path
  exclude that version or remove the dependency. For example,
  `eslint@10.17.0` declares `minimatch` as `^11.0.5`. That excludes the old
  `10.x` resolution on ESLint's path and still allows the affected `11.0.9`.
  The lockfile diff confirms the affected paths resolved to `11.0.27`.

Inspect the lockfile diff to confirm every affected resolution is outside the
advisory's affected range. Run `pnpm install --frozen-lockfile`, then run
`pnpm audit:prod` for production dependencies and `pnpm audit` for the full graph.

[PR #117]: https://github.com/sbolel/paste-to-markdown/pull/117

## Development Workflow

- Branch from the latest `main`.
- Keep pull requests scoped to one change or closely related set of changes.
- For conversion bugs, prefer small reproducible examples over large documents.
- Do not commit pasted private or sensitive content as fixtures, screenshots, or
  examples.
- Use sanitized and minimal HTML samples for bug reports and tests.
- Preserve the project's browser-local privacy expectations when proposing
  changes.

## Commit Messages and PR Titles

Conventional Commits are preferred for this project, but they are not currently
enforced by commit tooling.

Examples:

- `fix(conversion): preserve nested list indentation`
- `feat(ui): add markdown flavor selector`
- `docs(readme): clarify browser-local privacy behavior`

## Validation

Before opening a pull request for code changes, run:

```bash
pnpm check
pnpm audit:prod
```

For docs-only changes, run:

```bash
pnpm lint
```

### Full dependency audit

The Full dependency audit runs on pull requests to `main` and scans the root
`pnpm-lock.yaml`, including development and release tools. Its Actions
summary lists advisories by package and severity. Low and moderate findings are
advisory. High and critical findings fail the check. A scan that remains
unavailable after bounded transient retries also fails. If lockfile validation
fails, run `pnpm install --lockfile-only` with the pinned pnpm and include the
updated lockfile. For registry failures, check the reason in the summary and
rerun the workflow after the problem is resolved.

Use `pnpm -r why <package>` to trace a finding and compare with `pnpm audit:prod`
for the same revision. Review the advisory and update the dependency or the tool
that brings it in. The existing production audit applies its own policy.

Run `node scripts/full-dependency-audit.mjs` locally with pnpm 10.33.0. Run
`node --test scripts/full-dependency-audit.test.mjs` to exercise the check
against a local fixture registry.

After a successful hosted PR run and explicit approval to edit the `main`
ruleset, require the check name observed in GitHub Actions. Verify that a PR
with a failing result cannot merge.

## Accessibility

- Maintain keyboard navigation for interactive controls.
- Preserve visible focus states.
- Use semantic HTML where possible.
- Check screen-reader-friendly labels for controls and actions.

## Privacy and Security

- Pasted content should stay local to the browser.
- Do not add telemetry, remote logging, analytics, upload flows, or server-side
  processing without explicit maintainer review.
- Treat sample pasted content as potentially sensitive.

## Pull Requests

Please include:

- a short summary of the change
- screenshots or short recordings for UI changes
- the validation commands you ran
- the browsers tested when relevant
- links to related issues when applicable

## Code of Conduct

By participating in this project, you agree to follow the
[Code of Conduct](CODE_OF_CONDUCT.md).
