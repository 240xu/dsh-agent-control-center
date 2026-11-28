# dsh-agent-control-center

[English](README.md) | [中文](README.zh.md)

One control centre for a DeepSeek Harness profile: edit and back up `AGENTS.md`,
inspect tools, browse and archive sessions, read real token usage, export agent
metadata, run diagnostics, and apply templates — all from one settings page,
with no fake data and no writes outside the plugin's own directory.

Target: DSH `>=0.2.1-rc.1 <0.3.0` (`peerDependencies`: `@deepseek-ai/cordis`).
Developed and verified against DSH **0.2.2-rc.5**.

## Install

Use the host's official plugin entry (never hand-edit the profile):

```bash
# from npm
dsh plugin --profile web add dsh-agent-control-center

# or from a checkout / tarball
dsh plugin --profile web add /absolute/path/to/dsh-agent-control-center
npm pack && dsh plugin --profile web add ./dsh-agent-control-center-0.1.0.tgz
```

Then restart the Web GUI (the Host half mounts an HTTP channel at boot) and open
**Settings → Agent Control Center**. Uninstall with
`dsh plugin --profile web remove dsh-agent-control-center`.

## What it does

| Page | Capability | Data source |
|---|---|---|
| Overview | environment, module states, real counts, shortcuts | host services + sibling module summaries |
| AGENTS.md | discover the instruction chain, read bytes/hash/EOL/BOM, edit with optimistic locking, back up, restore, diff, 11 deterministic checks, budget | `dsh-agent-instructions` rules + host `fs` with version guard |
| Tools | read-only inventory with three states (registered / visible to an agent / called in history), error clusters, recent failures | `ctx.tools` + session event history |
| Sessions | list, search (title + id), group by workspace, archive/unarchive in batches, expandable detail with real activity statistics and lineage | `sessionQuery`, `workspaceRegistry`, `sessionPersistence` |
| Agent info | live agents, presets, default model, redacted export, field-level diff, import preview | `agents`, `agentPresets`, `agentDefaultModel` |
| Usage | real token accounting (input / cache read / cache write / output / calls), local-day trend, provider/model split, date picker, retention | session events `assistant/message.usage`, idempotent ledger |
| Diagnostics | 22 probes across host identity, capabilities, presets, instructions, tools, sessions, usage, configuration, storage, permissions; Markdown/JSON export; safe repairs only | host services + plugin storage |
| Templates | built-in AGENTS.md / convention / persona / tooling / diagnostics templates, source+render preview, variable fill, diff-before-apply, user templates | bundled JSON + plugin storage, applied through the AGENTS.md save pipeline |
| Restart & Resume | read-only detection of interrupted sessions (unclosed turns, unknown tool outcomes) with evidence; never resumes anything | `sessionQuery` + `dsh-session` repair semantics |

## Deliberate limits

- **No session deletion.** DSH 0.2.2-rc.5 exposes no public session-delete API;
  the page hides it and says so. Archiving is the supported action.
- **No automatic resume.** The Restart & Resume page only reports candidates and
  tells you to continue in the host's own session UI. Nothing is injected or
  appended.
- **No cost estimation / provider balance.** No trustworthy price list or
  currency is available, so no money is displayed.
- **Full-text search may be disabled.** When the deployment configures the
  session-query index with `openAt: never`, the page falls back to title/id
  substring matching and labels the degradation.
- **No `settings`/`credentials` writes.** Agent-info import only writes the
  plugin's own state; host configuration is reported as unavailable rather than
  improvised.
- **AGENTS.md editing only touches discovered chain files.** New files are not
  created; writes are version-guarded and backed up first.

## Storage and residue

Everything lives under `$DSH_HOME/dsh-agent-control-center/`
(overridable with the row's `storageDir` config):

```
state.json            settings + ignored issues + import records
usage-ledger.json     idempotent token ledger (version + per-session cursor)
backups/<file-key>/   pre-write copies of every instruction-file save (*.md + *.meta.json)
templates/            user templates
audit.jsonl           append-only audit (never file contents, never credentials)
cache/ tmp/           derived data; safe to delete
```

Uninstalling the plugin leaves this directory untouched. Delete it manually to
remove all plugin data; the host's own sessions, configuration, and other
plugins' storage are never written.

The plugin writes outside its directory only when you explicitly save an
instruction file (the original content is backed up first), and it always goes
through the host `fs` service with the caller's sandbox policy and version
guard.

## Configuration

Row `agent-control-center` in `cordis.patch.yml`:

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | turn the whole plugin off (no channel, no storage) |
| `storageDir` | `""` | absolute storage root; empty means `$DSH_HOME/dsh-agent-control-center` |
| `exposeDelete` | `false` | reserved; deletion stays hidden while the host has no API |
| `maxBackups` | `20` | pre-write backups kept per instruction file |
| `usageRetentionDays` | `180` | local-day retention of the ledger (7–730) |
| `usageReplaySessions` | `200` | sessions replayed on cold start |
| `usageReplayDays` | `30` | days replayed on cold start |
| `aiAnalysisEnabled` | `false` | reserved; the AI entry point is not shipped (no model calls from the plugin) |

Dangerous behaviour is off by default: no deletion, no resume, no subprocesses,
no outbound network requests from the plugin.

## Development

```bash
node scripts/build-client.mjs   # concatenates src/client into client.js + self-checks
node --test tests/*.test.mjs    # 153 behaviour tests
node scripts/verify.mjs         # contract gate: files, forbidden patterns, i18n parity
```

The client half is hand-written lazy-CJS (`window.__ModuleLoader__.load`) with no
bundler; only `react` and the host UI primitives are required from the client
module table. Host code is plain ESM under `lib/`.

## Attribution

Behaviour specifications were modelled on `dsh-archived-sessions` (MIT,
Zephyr-vibe) and `@linxin666/dsh-usage` (Apache-2.0, linxin666). This is an
independent implementation: no copied source, no runtime dependency, no access
to their storage. See [LICENSE](LICENSE) and
[docs/02-REFERENCE-PROVENANCE.md](docs/02-REFERENCE-PROVENANCE.md).
