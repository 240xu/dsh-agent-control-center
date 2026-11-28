<!--
Thanks for the PR. Keep it focused: one logical change per PR.
See CONTRIBUTING.md for the gates, code style and release flow.
-->

## What does this PR change?

<!-- One or two sentences. Link the issue: "Closes #123". -->

## Why?

<!-- The user-visible problem or the maintenance reason. -->

## Type of change

- [ ] Bug fix
- [ ] New feature / capability
- [ ] UI / UX
- [ ] Documentation
- [ ] Refactor / tests / chores (no behaviour change)

## How was this verified?

Paste the commands you actually ran, with results. Do not tick a box you did not run.

- [ ] `node scripts/build-client.mjs`
- [ ] `node --test tests/*.test.mjs`
- [ ] `node scripts/verify.mjs`
- [ ] Manual browser smoke on an isolated DSH profile (required for UI changes)
- [ ] Other (describe):

<!-- Example:
node scripts/build-client.mjs  → client.js written: 545087 bytes, pages=[…], i18n keys=…
node --test                     → tests 153 / pass 153 / fail 0
node scripts/verify.mjs         → modules: 9×ready / verify: ok
-->

## Screenshots or recordings

<!-- Required for UI changes: before/after. Redact credentials and session contents. -->

## Checklist

- [ ] `client.js` was regenerated from the changed `src/client/**` sources and committed with them (never edited by hand).
- [ ] Docs updated where facts changed: `README.md` **and** `README.zh.md` (same facts both sides); `docs/07-GUIDE.md` for user flows; `docs/09-ARCHITECTURE.md` for modules/flow/storage/extension points; `CHANGELOG.md`.
- [ ] No new runtime dependencies, no network calls, no subprocesses, no `eval`; client code only `require('react')`.
- [ ] Missing data is reported as `{ available: false, reason }`, never as `0` or a sample value.
- [ ] zh/en i18n key sets stay identical; no hardcoded UI copy.
- [ ] No secrets, credential values, session contents or personal paths in fixtures, screenshots, or logs.
- [ ] Files use LF and end with exactly one trailing newline.

## Risk and rollback

<!-- What could break, and how would a maintainer revert or disable it?
     Plugin-level: the row's `enabled: false` disables everything without uninstalling. -->
