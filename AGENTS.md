# Repository Guidelines

## Session Context

At the start of a session and after compaction, read `.agent/plan.md` and `.agent/progress.md` first. Read `.agent/graph.md` when it exists. Then read `docs/PROJECT-CONTEXT.md` for product context. Verify the branch and working tree before resuming.

Keep one numbered task plan in `.agent/plan.md`. For each item define its result and how to check it. In `.agent/progress.md`, record an item as done only after doing the work and observing that check pass. Include the item number, changed paths, and command, result or CI link. Record partial work, failures, remaining checks and the exact next action separately. A passing baseline or a green run on an older commit is not evidence for a new change.

Preserve existing features, user data and personal appearance during improvements. Do not delete, disable, weaken or newly skip tests, jobs or assertions just to make CI green. Fix the cause and exercise the affected behavior. When the user requests GitHub Actions monitoring, follow the workflows for the published commit through completion. Record the exact commit SHA, run URLs, conclusions and any skipped or unavailable checks in the progress journal. Report 100% passed only if every applicable check actually passed.

## Project Structure

This repository packages VS Code Workstation. `bin/` contains the CLI entry point, and `lib/` contains installer and configuration logic. `config/`, `rules/`, `skills/`, and `agents/` hold the managed profile. `extensions/` contains local IDE extensions; `resources/` contains bundled runtime assets. Windows setup scripts live in `scripts/`. Tests are in `tests/` and documentation in `docs/`.

## Development and Verification

Use Node.js 24 or newer and npm 10 or newer.

- `npm start` runs the setup CLI; `npm run doctor` runs diagnostics.
- `npm test` runs the main Node test suite.
- `npm run test:coverage` runs the coverage workflow.
- `npm run test:bootstrap` runs the Windows bootstrap tests; `npm run test:powershell` runs the font staging tests with PowerShell.
- `npm run build:stability`, `npm run build:appearance`, and `npm run build:calm-typescript` package the corresponding extensions.

Check a command's effects before running installers or live integration tests against a personal IDE profile.

## Style and Naming

Follow `.editorconfig`: UTF-8, LF line endings, three-space indentation, and a final newline. Match the surrounding file when modifying existing code; much of `lib/` uses CommonJS and two-space indentation. Use descriptive camelCase identifiers and existing kebab-case file names. Preserve platform-specific behavior and established configuration formats.

## Testing

Node tests use `node:test` and `node:assert/strict`; name new suites `tests/test-<feature>.mjs`. Run a focused suite with `node --test tests/test-jsonc.mjs`, then run `npm test` when relevant. Add regression coverage for changed behavior and run platform-specific checks when the environment supports them. Report skipped or unavailable live checks explicitly; no fixed coverage threshold is specified.

## Commits and Pull Requests

Recent commits use short, imperative subjects, such as `Preserve personal preferences by default`. Keep each commit focused. In a pull request, describe the behavior changed, relevant issues, commands and platforms tested, and any remaining limitations. Include screenshots for visible IDE changes.

## Configuration Safety

Preserve personal settings and extensions during ordinary updates. Never commit credentials, tokens, session data, or private configuration. Changes affecting permissions, cleanup, or backups should retain explicit user choice and have focused tests.
