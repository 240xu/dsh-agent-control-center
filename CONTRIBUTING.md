# Contributing

Thanks for helping improve `dsh-agent-control-center`. This document covers the
local setup, the gates every change must pass, code style, and the release flow.
For behaviour and architecture background read
[docs/01-CONTRACT.md](docs/01-CONTRACT.md) and
[docs/09-ARCHITECTURE.md](docs/09-ARCHITECTURE.md); for user-facing behaviour see
[README.md](README.md) and [docs/07-GUIDE.md](docs/07-GUIDE.md).

## Requirements

- **Node.js `>=22.19`** (`.nvmrc` pins `22.19`; CI runs Node 22 and 24).
- **No package installation.** The plugin has zero runtime dependencies; tests and
  gates use Node built-ins only. There is no `pnpm install` / `npm install` step.
- Optional but recommended for UI or host-integration work: a DSH installation in
  the supported range (`>=0.2.1-rc.1 <0.3.0`; developed against `0.2.2-rc.5`).

## Local setup

```bash
git clone https://github.com/240xu/dsh-agent-control-center
cd dsh-agent-control-center
node -v            # must be >=22.19
node scripts/build-client.mjs
```

`client.js` is a **generated artifact**. Never edit it by hand; edit
`src/client/**` and rebuild.

## Gates

Every change must pass all three; CI enforces them on Node 22 and 24 plus a
packed-tarball smoke check.

| Command | What it proves |
|---|---|
| `node scripts/build-client.mjs` | `client.js` is generated, syntactically valid, its factory executes, zh/en i18n key sets match, and the bundle stays under 1.5 MiB. |
| `node --test tests/*.test.mjs` | Behaviour suite. Tests must not touch the real `$DSH_HOME` and must not use the network. |
| `node scripts/verify.mjs` | Required files exist, all nine modules are complete, the client bundle has no forbidden `require`/DOM/`eval` usage, and package metadata points at the right entry points. |

`npm run verify` is `build-client.mjs && verify.mjs`. A manual browser smoke test
is expected for UI changes — use an **isolated** DSH profile and a spare port,
never the profile that is serving your current session:

```bash
mkdir -p /tmp/acc-dev && cd /tmp/acc-dev
dsh plugin --profile accdev add /absolute/path/to/dsh-agent-control-center
DSH_PROFILE=accdev dsh --profile accdev --port 38080 --no-open
# open the GUI, Settings → Agent Control Center, walk the changed page
```

## Project layout

| Path | What lives there |
|---|---|
| `index.js` | Host entry: config, module manifest, HTTP route mounting |
| `lib/core/` | Config, HTTP envelope/fence, registry, storage, atomic writes, path fence, capability table, diff, markdown checks, usage ledger |
| `lib/modules/a…n` | One file per feature module (`a-agents` … `n-remote`) |
| `src/client/` | Client sources: `kernel.js`, `app.js`, `pages/*.js`, `i18n/*.js` (plain scripts, no bundler) |
| `scripts/` | `build-client.mjs`, `verify.mjs`, `release.mjs` |
| `tests/` | `node --test` suites and shared helpers |
| `templates/` | Bundled read-only template JSON |
| `docs/` | Contract, provenance, authoring, acceptance evidence, UX record, user guide, architecture |

## Code style

- **ESM only** (`"type": "module"`), no CommonJS in host code. Host code imports
  Node built-ins only; host services are read through `ctx.get('<name>')` with a
  method-existence guard, never imported from the host's internals.
- **Comments:** JSDoc on modules and exported functions; explain _why_ and the
  contract (preconditions, invariants, failure behaviour), not the control flow.
- **Errors:** use `lib/core/errors.js` helpers at the HTTP boundary. User-facing
  messages are short; stack traces and file contents never enter `message` or
  `hint`. Failed writes must be recoverable or explicitly reported.
- **No fabricated data:** when a capability is missing return
  `{ available: false, reason, hint? }`; never substitute `0` or sample values.
- **No new dependencies.** Host modules use Node built-ins; client sources may only
  `require('react')` (the build-time factory probe rejects any other specifier, and
  `scripts/verify.mjs` keeps a wider allow-list only for host-provided client
  modules).
- **No network, no subprocess, no `eval`** in plugin code.
- **Config fails loud:** new config fields need a default in
  `lib/core/index.js`, explicit validation, and a default in `cordis.patch.yml`.
- **Client sources are plain scripts:** no `import`/`export` inside `src/client/`;
  cross-file symbols hang off `ACC`. Every page exposes loading/error/empty
  states and all copy goes through zh/en dictionaries with identical key sets.
- **Styling** uses the host's real `--dsw-alias-*` tokens; no dark-mode
  `@media` branches (the host overrides the variables on `<body>`) and no
  third-party CSS.
- **Files** end with exactly one trailing newline; line endings are LF (see
  `.gitattributes` and `.editorconfig`).
- **Tests** describe behaviour: cover the happy path with real-shaped data, the
  boundaries (empty/invalid/oversized), the degraded path (missing capability),
  and at least one failure path. Use `makeTempHome`/`fakeCtx` from
  `tests/helpers.mjs` — never the real `$DSH_HOME`.

## Commits

Use Conventional Commit-style messages, matching the existing history:

```
feat(ui): deep UI/UX overhaul of the control centre
fix(agents): reject saves when the backup cannot be written
docs(readme): document the FULL/PARTIAL capability table
chore: release helper and CI gate
```

- Imperative subject, ≤72 characters, scope in parentheses where useful
  (`agents`, `sessions`, `usage`, `meta`, `diagnostics`, `templates`, `instruction`,
  `core`, `ui`, `readme`, `ci`).
- One logical change per commit. Regenerate `client.js` in the same commit as the
  client sources it came from.
- Explain _why_ in the body when the change is not self-evident, and reference
  the issue it closes.

## Pull requests

1. Branch from `main` (`feat/…`, `fix/…`, `docs/…`).
2. Run the three gates locally and paste the commands you actually ran.
3. Fill in the PR template: what changed, why, how it was verified, and — for UI
   changes — before/after screenshots or a short recording.
4. Keep generated output (`client.js`) and its sources together; do not reformat
   unrelated files.
5. If behaviour changes, update the affected docs in the same PR:
   - `README.md` **and** `README.zh.md` (same facts on both sides),
   - `docs/07-GUIDE.md` for user-visible flows,
   - `docs/09-ARCHITECTURE.md` for module/flow/storage/extension-point changes,
   - `CHANGELOG.md` under `Unreleased` (or the next version heading).
6. Never claim a verification you did not run. If something is unverified, write
   "unverified" and say how it could be verified.

## Releasing (maintainers)

1. Update `CHANGELOG.md` (the release script commits the working tree as-is).
2. Dry run the gates and the version bump without publishing:

   ```bash
   node scripts/release.mjs patch --dry-run
   ```

3. Publish:

   ```bash
   node scripts/release.mjs patch|minor|major [--notes "summary"]
   ```

   The script runs, in order: build client bundle → full test suite → contract
   gate → `npm version <bump> --no-git-tag-version` → `npm pack` → git commit →
   annotated tag `v<version>` → `git push origin HEAD --tags` → `npm publish`
   to `https://registry.npmjs.org`. It stops at the first failure, so a
   half-released version cannot land.

4. Requires npm publish rights for the package and a configured `~/.npmrc`
   token; do not release from a fork. Verify the published tarball contains
   `index.js`, `client.js`, `lib/`, `templates/`, `cordis.patch.yml`, `docs/`
   (including the `docs/assets/` images referenced by the READMEs).

## License

By contributing you agree that your contribution is licensed under the
repository's [MIT license](LICENSE).
