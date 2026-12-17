# Plan: fleet probes and `fleet check`

Status: milestone 1 built and tested (uncommitted); the rest is proposal. Written after the Nov 4 2026 Forward Email latency incident, where
most of the diagnosis was hand-pasted ssh commands. The runbook ("Forward Email Latency Runbook")
holds the checks; this plan turns them into something the CLI runs across the fleet.

## Goal

One command answers "which layer is unhealthy, and what do I do about it?" across all hosts, using
read-only probes, and hands anything that needs sudo or changes state back to the user as an exact
command with a reason.

```sh
node-prof-cli fleet check --profile latency --save runs/   # all hosts, SOP order, verdict table
node-prof-cli fleet run pm2-exits --hosts api,imap          # one probe, raw per-host output
node-prof-cli fleet diff runs/2026-11-04T18-30 runs/2026-11-05T09-00
node-prof-cli fetch reports --hosts imap                    # pull /var/tmp/node-reports/*.json
node-prof-cli summarize report.20261104.164821.208257.0.001.json
```

## Principles

- **Read-only by construction.** Every probe declares `mutates: false` and the runner refuses a
  probe without it. The CLI never runs sudo; a probe that needs root becomes a handoff item.
- **Probes are data, reviewed like code.** Shell lives in probe files, never assembled from user
  input. Parameters (an app name, a pid) are validated against a strict pattern before use.
- **Bounded.** Per-probe timeout, output cap, fan-out concurrency from `fleet.json`.
- **Partial results are normal.** An unreachable host or a failed probe is reported, never fatal,
  the same contract as `fleet ps`.
- **I do not run ssh.** The user runs the CLI (or `! node-prof-cli ...`); results land in
  `runs/` and in the conversation, where local analysis (`summarize`, `diff`, verdicts) works on
  files without touching a server.

## Where the Forward Email probes live

node-prof-cli is published to npm under MIT, so it must not hardcode our paths
(`/mnt/storage_do_1`, `auth_inflight_production:*`, `/var/tmp/node-reports`).

- **node-prof-cli:** the engine (probe loader and validator, runner, parsers, verdict rules, saved
  runs, `fetch`, report summaries) and a few generic probes in `probes/`.
- **Its own repo for now (decided):** the Forward Email pack: sqlite, mongo, redis, mx, imap and logs
  probes plus the `latency` profile. It is loaded with `--probes <dir>` or `$NODE_PROF_PROBES`; a
  `probes` key in `fleet.json` can replace that in milestone 3. It can move into `forwardemail.net`
  later without changing the engine.

## Probe format (built in milestone 1)

One `.sh` file per probe. The leading comment block is the metadata, so the script stays a script a
reviewer can read:

```sh
#!/bin/sh
# probe: pm2-exits
# summary: pm2 process exits per hour and by signal
# roles: node            # role, group or selector terms; "all"; -x excludes
# mutates: false         # required
# timeout: 30s
# param: app optional
# needs: sudo            # optional: never run by the CLI, handed to the user
```

- `roles` use the same selectors as `--hosts`, so a probe only runs where it applies; a role the
  fleet does not have is no hosts, not an error.
- The loader refuses a probe without `mutates: false`, with an unknown header key, or whose script
  looks like it changes state (a scan, not a sandbox; every probe is still read by a person).
- Parameters become quoted `PROBE_<NAME>` environment variables, never part of the script text.
- The script goes to the host as `sh -c '<script>'`, not on stdin: a command inside a script that
  reads stdin (pm2, ssh, cat) would swallow the rest of it. This replaced the earlier idea of
  `sh -s` plus stdin support in `exec`.
- Parsers (`parse:`) are not part of the format yet; they arrive with the verdicts in milestone 4.
  Raw output is always kept.

## Probes, from the runbook and the incident

| Probe                | Roles    | What it answers                                                          | Parser                 |
| -------------------- | -------- | ------------------------------------------------------------------------ | ---------------------- |
| `pm2-exits`          | node     | crash loops: exits per app per hour, by signal                           | counts per hour/signal |
| `pm2-ps`             | node     | restarts, uptime, RSS vs the fleet file's `apps`                         | reuses `fleet ps`      |
| `node-limits`        | node     | effective heap limit, flags on running workers (is `node_args` applied?) | heap MB, flag list     |
| `reports-list`       | node     | crash reports present in `/var/tmp/node-reports`                         | newest-first list      |
| `cron-pm2`           | all      | hand-added pm2 crons and the systemd reload timer                        | line match             |
| `host-memory`        | all      | free, swap used, `vmstat` si/so, memory pressure                         | swap %, paging yes/no  |
| `deploy-state`       | node     | `.deploys` tail and `git log -1` (timeline step)                         | hash, time             |
| `sqlite-slow`        | sqlite   | `[SLOW_REQUEST]` by action, alias, pid, duration; `[SLOW_MAINT]` stages  | rollups                |
| `sqlite-wal`         | sqlite   | WAL files over 50 MB: count and size                                     | numbers                |
| `sqlite-log-paths`   | sqlite   | where the logs really are (`pm2 describe`)                               | paths                  |
| `mongo-memory`       | mongo    | tcmalloc heap vs allocated, WiredTiger cache, VmSwap                     | GB figures             |
| `mongo-conns`        | mongo    | connections, `totalCreated`/uptime, `currentOp` over 5s                  | numbers                |
| `mongo-ttis`         | mongo    | latest TTI documents (runbook step 1)                                    | per-provider ms        |
| `mongo-backlog`      | mongo    | emails queued/deferred/locked                                            | counts                 |
| `redis-health`       | redis    | memory, evicted_keys, slowlog, latency, `tti_lock`, sync keys            | numbers                |
| `redis-auth-slots`   | redis    | leaked `auth_inflight_*` keys                                            | count                  |
| `mx-defers`          | mx1, mx2 | 421 defers and wsp timeouts                                              | counts                 |
| `logs-slow-requests` | logs     | "took longer than 10s" per host per hour from the Logs collection        | table                  |

The mongo, redis and logs probes need credentials. They use whatever is already set up on the host
(for example a `~/.mongoshrc` or an env file); the CLI stores no secrets. See open question 1.

## Verdicts and the `latency` profile

`fleet check --profile latency` runs the SOP's layers in order and prints one row per layer:

| Layer         | Probes                                              | Example rule                                        |
| ------------- | --------------------------------------------------- | --------------------------------------------------- |
| 0 crash loops | `pm2-exits`, `node-limits`, `reports-list`          | more than 6 exits per app per hour: bad             |
| 1 timeline    | `deploy-state`, `cron-pm2`, `pm2-ps`                | stray cron, uptime much younger than siblings: warn |
| 2 sqlite      | `sqlite-slow`, `sqlite-wal`, `host-memory`          | one pid holds most slow requests: bad               |
| 3 api / mongo | `mongo-conns`, `mongo-memory`, `logs-slow-requests` | heap more than 3x allocated; live paging: bad       |
| 4 mx / imap   | `mx-defers`, `pm2-exits`                            |                                                     |
| 5 redis       | `redis-health`, `redis-auth-slots`                  | evicted_keys above 0; leaked slots: warn            |

It always runs every layer (probes are cheap and read-only) and sorts the output by severity, so a
crash loop is the first line even when sqlite also looks odd. Thresholds live in the verdict rules,
not in code, so we can tune them without a release.

## Handoff

Every run ends with a "needs you" list, for example:

```
needs you
  imap-dp-dv-co   sudo dmesg -T | grep -iE 'out of memory|killed process'   (kernel OOM kills need root)
  mongo-dp-dv-co  restart mongod in a quiet window   (tcmalloc heap 31 GB vs 6.4 GB allocated)
```

It is the same split we use in chat, written down: the CLI observes and proposes; a person acts.

## Saved runs and diff

`--save <dir>` writes `<dir>/<timestamp>/{manifest.json,<host>/<probe>.txt,<host>/<probe>.json}`.
`fleet diff a b` compares parsed metrics and verdicts, so "did crashes per hour drop after the
deploy?" is one command. Fixtures for the tests are real outputs from Nov 4 (pm2.log exit lines,
`vmstat`, the tcmalloc line, the crash report header).

## Crash reports

- `fetch reports --hosts <h>`: scp the files from `/var/tmp/node-reports` (the roadmap's `fetch`).
- `summarize report.*.json`: event, trigger, per-space heap usage, JavaScript stack (flagging an
  empty stack as "died in native code"), RSS, host free memory, and the command line (shows whether
  `node_args` took effect).

## Capture safety (follow-ups to the existing commands)

- `--pick <rule>` for cluster workers: `rss`, `youngest`, `restarts`.
- Refuse a full heap snapshot on a process near its heap limit (the default threshold already does
  this at 2 GB used; also read `heap_size_limit` and refuse above 70% of it) and point at `heap-sample`.
- Fill in `roles[].apps` in `fleet.json` (api, proxy, imap-993/2993/2143, managesieve-4190,
  sqlite, sqlite-bree, sqlite-worker, ...), which activates "expected but not running".

## Milestones

Each ends with tests (`node --test`, using `test/fixtures/fake-ssh.js`) and the README/guide updated.

1. **Engine. Done.** Probe loader and validator, `fleet probes`, `fleet run`, output cap, the sudo
   handoff, and the generic probes `pm2-exits`, `host-memory`, `cron-pm2`, `node-limits` and
   `kernel-oom`. Tested with a fake ssh and a golden test on real Nov 4 `pm2.log` lines.
2. **Reports. Done.** `fetch reports` (newest n per host, owner-only copies, already-fetched
   files kept) and `summarize` for `report.*.json`: heap limit and spaces, native frames, and
   notes (large-object share, no JavaScript stack, default limit in effect, host headroom). The
   environment and network sections of a report are never read into a summary. Tested on the
   Nov 4 report.
3. **Forward Email pack** in its own repo: sqlite, mongo, redis, mx, logs probes,
   with parsers for the ones that need them.
4. **`fleet check`.** Profiles, verdict rules, "needs you", `--save`, `fleet diff`.
5. **Capture safety** items above, `fleet.json` `apps`, docs.

Milestones 1 and 2 alone replace most of what was pasted by hand on Nov 4.

## Decisions and open questions

1. **Credentials (decided: password auth on each mongo and redis host).** Probes never hold a secret.
   Milestone 3 adds a `# secret: MONGO_PASSWORD` header. The CLI reads the value from its own
   environment (or a prompt) and sends it over ssh's stdin, which needs stdin support in `exec`; the
   script's wrapper reads it into the variable. It must never go in the `sh -c` argument, because
   that is visible in `ps` on the host while the probe runs. Until then the mongo and redis probes
   are run by hand.
2. **Where the sqlite logs go (open).** `ecosystem-sqlite.json` and `pm2 describe` disagree for other
   apps (`/var/log/pm2` vs `~/.pm2/logs`) and no `[SLOW_REQUEST]` line has been found. Needs a look
   on the host before the sqlite probe is written; `pm2 describe sqlite | grep "log path"` first.
3. **pm2 health check (reviewed).** `pm2-health-check.timer` runs every 10 minutes and emails/SMSes
   when pm2 is missing, has no processes, has a stopped or errored process, or the process-name list
   differs from `pm2 save` (`ansible/docs/PM2_MONITORING.md`, `node.yml`). It never restarts
   anything. Opening an inspector leaves a process `online`, so captures and probes do not trip it;
   a heap snapshot that kills a worker would only alert if the worker were caught stopped. So the
   `--maintenance-marker` roadmap item is dropped: creating `/run/forwardemail-pm2-maintenance`
   needs root, so it would be a handoff step, and nothing in our flow needs it.
   Related for rollouts: `pm2 delete` then `pm2 start` keeps the names, so there is no drift alert,
   but `pm2 save` should follow so the saved process list has the new `node_args`.
4. **Reading `/var/log/mongodb/mongod.log` as `deploy` (decided: yes).** Probes may try; if the file
   is not readable the probe reports that and the step goes to the handoff list.
5. **Where the Forward Email pack lives (decided).** Its own repo for now.
6. **`node` group.** `fleet.json` defines it as imap, pop3, smtp, api, bree, sqlite, mx1, mx2, which
   leaves out `web`, `caldav` and `carddav`, also pm2 hosts. The pm2 probes use `roles: node`, so add
   those roles to the group if they should be covered. `fleet.json` also has no `logs` host.
