# Security policy

## Supported versions

| Version | Supported |
|---|---|
| `0.1.x` | ✅ Yes — current release line |
| older / unversioned snapshots | ❌ No |

Supported host range: DSH `>=0.2.1-rc.1 <0.3.0` (verified against `0.2.2-rc.5`).
Security fixes ship as a patch release on the current line.

## Reporting a vulnerability

Please **do not open a public issue** for a suspected vulnerability.

Use GitHub's private vulnerability reporting on this repository:
**Security → Advisories → Report a vulnerability**
(<https://github.com/240xu/dsh-agent-control-center/security/advisories/new>).

Include what you can:

- affected plugin version (and DSH version, Node version, profile),
- a minimal reproduction or exact request/response when the issue is in the HTTP
  channel,
- observed impact and the security boundary you believe is crossed,
- whether the same issue reproduces without the plugin installed.

Reports are handled on a best-effort basis by the maintainer; no response SLA is
promised. We ask for a reasonable window to investigate and ship a fix before any
public disclosure, and will credit reporters who want it.

Never include real credentials, session contents, or other people's data in a
report. Redact tokens and paths.

## Security design

The full boundary list is in [README.md](README.md#permissions-and-security-boundaries);
the short version:

- **One HTTP prefix, same-origin only.** The plugin mounts exactly
  `/__agent-control-center/{health,api}` through the host Web server. It first
  delegates to the host's `connection.requestRejection` guard; without it, it
  requires a loopback peer, rejects `sec-fetch-site: cross-site`, and requires a
  present `Origin` to match the request `Host`. Only `POST` + `application/json`
  is accepted on `/api` (1 MiB body cap, 10 s read timeout); unknown methods are
  404.
- **No plugin-level CSRF token.** The client sends `credentials: 'same-origin'`
  and relies on the host's session handling. The plugin fence is not a
  replacement for host authentication.
- **Filesystem fence.** Reads and writes are normalised with `realpath` and must
  stay strictly inside an allowed root; writes must additionally target a file
  already allow-listed by instruction-chain discovery. Symlink escapes are
  rejected.
- **Writes via the host, backup first.** Instruction-file saves use the host `fs`
  service with `replaceIfVersion`, an explicit caller `sandboxPolicy`, a
  mandatory pre-write backup, read-back verification and rollback on mismatch. A
  failed backup refuses the write.
- **Least data.** Plugin storage is `0700`/`0600` under
  `$DSH_HOME/dsh-agent-control-center/`, written atomically. The audit trail
  stores operations, targets and outcomes — never file bodies, session bodies or
  credential values. Diagnostics call `settings.describe({ redactSecrets: true })`
  and read credential metadata only. Exports and reports contain no secrets and
  no session content; preset YAML is masked line by line.
- **No outbound activity.** No HTTP requests, no subprocesses, no `eval`, no
  model calls, no third-party runtime dependencies.
- **No host configuration writes.** The plugin never writes host
  `settings`/`credentials`; when a requested operation has no safe public host
  write path it reports `not_supported` instead of improvising.

## Known limitations and trust assumptions

- **In-process, same privileges.** The plugin runs inside the DSH host process
  and can do what the host process can do. It is not a sandbox; a compromised or
  malicious host service exposes the plugin's data to that service.
- **The plugin trusts the host's request guard.** If a deployment exposes the Web
  GUI behind an unauthenticated reverse proxy, requests reaching the host may look
  like authenticated local traffic. Protect the GUI at the network/proxy layer;
  the plugin's fence cannot compensate for a missing host login.
- **Local attackers are out of scope.** A local process running as the same OS
  user can read and modify the plugin's storage directory, the DSH profile and
  the instruction files directly. The plugin's guards protect against accidental
  overwrite and cross-site browser requests, not against a hostile local user.
- **Read-only means read-only.** The diagnostics probes, tool and session views and exports
  do not perform repairs, session deletion or automatic resume, by design.
- **Status detection is single-process.** "Not live" means "not in this host
  process's memory"; it is not a guarantee about other processes.

## Out of scope

- Vulnerabilities in DSH itself or in other plugins — report those upstream.
- Misconfigured deployments (unauthenticated reverse proxy, world-readable
  `$DSH_HOME`, exposed DSH port).
- Denial of service through resources the host itself controls (for example a
  profile with an enormous session corpus); bounds inside the plugin are
  documented, but host-level resource limits are the host's responsibility.
- Findings that require modifying the plugin's own files or reading its data with
  local OS-user access.

## Data collection

The plugin collects nothing. It has no telemetry, makes no network requests, and
stores only the local data listed in the README (settings, usage ledger, audit,
backups, user templates). Uninstalling the plugin leaves that directory on disk;
delete it manually if you want the data removed.

## Opt-in outbound requests (subscription quotas)

With `quotaProviders` empty the plugin makes **no** outbound request. When a provider
is configured it sends exactly one `GET` to that provider's quota endpoint, using the
credential read from the provider's own login file (Claude Code / Codex) or from the
configuration. The credential is placed only in the `Authorization` header of that
request; it is never written to the plugin storage, returned to the client, or logged.
Failures are reported as status codes with hints, never as invented numbers. There is
no token refresh and the plugin never writes a first-party credential file.
