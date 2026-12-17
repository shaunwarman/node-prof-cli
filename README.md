# node-prof-cli

Heap snapshots, CPU profiles, and allocation sampling of a **running** Node.js process, on
your machine or on a server over ssh, streamed to your disk. Nothing is installed or written on
the server, and the process keeps running.

```sh
npx node-prof-cli ps --host deploy@app1          # which Node processes are there?
npx node-prof-cli stats 41213 --host deploy@app1 # how big is the heap? is a snapshot safe?
npx node-prof-cli cpu 41213 --host deploy@app1 --duration 30s
npx node-prof-cli heap-sample 41213 --host deploy@app1 --duration 2m
npx node-prof-cli heap 41213 --host deploy@app1
npx node-prof-cli summarize app1-41213-2026-09-17T15-28-06.heapsnapshot
```

How it works: SIGUSR1 makes any Node process open its inspector on `127.0.0.1:9229`. The CLI
connects over the DevTools protocol (through an ssh port forward for remote hosts), captures,
writes the file locally, and closes the inspector again. It works on production processes
without restarting them or changing their flags, including pm2 cluster workers.

Read `node-prof-cli guide` (also below) before profiling production. It covers what pauses the
process, what does not, and how to pick a pid under pm2.

## Requirements

- Node 22 or newer where the CLI runs (it uses the built-in WebSocket; no runtime dependencies).
- Target processes: Node 18 or newer, on Linux or macOS. Windows targets are not supported (no
  SIGUSR1); the analysis commands work anywhere.
- For remote hosts: `ssh` on your PATH and access as the user that owns the process.

## Install

```sh
npx node-prof-cli guide          # nothing to install
npm install -g node-prof-cli     # or global
```

## Quick start

Local process:

```sh
node-prof-cli ps                     # find the pid
node-prof-cli stats <pid>
node-prof-cli cpu <pid> --duration 20s
node-prof-cli summarize local-<pid>-*.cpuprofile
```

Remote process (pm2 host, app user `deploy`):

```sh
node-prof-cli ps --host deploy@10.0.0.5
node-prof-cli heap-sample 41213 --host deploy@10.0.0.5 --duration 2m --out ./captures
node-prof-cli summarize captures/10.0.0.5-41213-*.heapprofile
```

`--host` takes anything your `ssh` accepts: `user@host`, an alias from `~/.ssh/config`, with
jump hosts, keys and MFA handled by ssh itself.

## Commands

```
node-prof-cli <command> [options]

Capture (needs a pid; add --host for a remote server)
  stats <pid>         heap used/total, rss, uptime; says whether a full snapshot is safe
  heap <pid>          full heap snapshot                  -> .heapsnapshot   (pauses the process)
  cpu <pid>           sampling CPU profile over a window  -> .cpuprofile     (no pause)
  heap-sample <pid>   allocation sampling over a window   -> .heapprofile    (no pause)
  detach <pid>        close the inspector on a process
  ps                  list Node processes (pm2 view when available)

Analyse (local files, no process needed)
  summarize <file>    top classes (.heapsnapshot), functions (.cpuprofile, .heapprofile),
                      crash analysis (Node diagnostic report, report.*.json)
  diff <a> <b>        what grew between two .heapsnapshot files

Fleet (many hosts in one inventory)
  fleet init          scaffold fleet.json from your ~/.ssh/config, for review
  fleet hosts         show exactly which hosts a selector resolves to
  fleet lint          check fleet.json for errors and warnings
  fleet ps            processes across a host set, in one table
  fleet probes        list the read-only probes and how many hosts each applies to
  fleet run <probe>   run one probe across a host set; raw output per host

Other
  guide               how to prepare, which capture to use, what is safe
```

Exit codes: `0` ok, `1` error, `2` usage, `3` refused (size threshold or declined confirmation).
Options a command does not use are accepted with a `note: --x ignored by <command>` on stderr.

### Global options

| Option                 | Default            | Meaning                                                                                                                                |
| ---------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `--host <user@host>`   | local              | Remote host or ssh alias. Everything runs through your `ssh`.                                                                          |
| `--port <n>`           | 9229               | Inspector port on the target. Only needed for processes started with `--inspect-port`.                                                 |
| `--ssh-opt <opt>`      |                    | Extra `ssh -o` option, repeatable, e.g. `--ssh-opt ProxyJump=bastion`.                                                                 |
| `--no-compress`        | compress on        | Turn off ssh compression on the inspector tunnel. Leave it on: snapshots are JSON and the target stays paused for the whole transfer.  |
| `--json`               | off                | Exactly one JSON object on stdout; progress and warnings go to stderr.                                                                 |
| `--yes`, `-y`          | off                | Skip confirmations (the remote full-snapshot prompt).                                                                                  |
| `--verbose`            | off                | Extra progress output and stack traces.                                                                                                |
| `--help`, `-h`         |                    | Usage.                                                                                                                                 |
| `--fleet <path>`       |                    | Fleet file. Default: `$NODE_PROF_FLEET`, then `./fleet.json`, then `~/.config/node-prof-cli/fleet.json`.                               |
| `--hosts <selector>`   | `all`              | Which hosts to act on. See [Fleet](#fleet).                                                                                            |
| `--ssh-config <path>`  | `~/.ssh/config`    | ssh config read by `fleet init` and `fleet lint`.                                                                                      |
| `--concurrency <n>`    | fleet file, else 8 | How many hosts are worked on at once.                                                                                                  |
| `--timeout <time>`     | `60s`              | Wall clock allowed per host before it is recorded as failed.                                                                           |
| `--no-multiplex`       | multiplex on       | Fleet commands share one ssh connection per host; this turns that off.                                                                 |
| `--probes <dir>`       |                    | Extra directory of probe `.sh` files, repeatable. Also `$NODE_PROF_PROBES` (colon separated). Later directories override earlier ones. |
| `--param <name=value>` |                    | `fleet run`: a probe parameter, repeatable.                                                                                            |

### `ps`

Lists Node processes on the host. With pm2 present it uses `pm2 jlist` (name, instance id,
status, restarts) and fills in owner and memory from `ps`; without pm2 it lists every process
whose executable is `node`. The pm2 daemon is labelled and never a valid target.

| Option       | Default  | Meaning                                                     |
| ------------ | -------- | ----------------------------------------------------------- |
| `--no-probe` | probe on | Skip checking which pid currently holds the inspector port. |

```
SRC  NAME      ID    PID  USER    RSS      STATUS  RESTARTS  UPTIME  INSPECTOR
---  --------  --  -----  ------  -------  ------  --------  ------  ---------
pm2  web        0  41213  deploy  1.2 GB   online         0  6h 12m
pm2  web        1  41220  deploy  1.1 GB   online         0  6h 12m  open :9229
pm2  imap-993   6  41302  deploy  1.9 GB   online         3  8m 06s
```

Read RESTARTS and UPTIME together: an instance much younger than its siblings with RSS climbing
towards `max_memory_restart` is the one to `heap-sample` first.

### `stats <pid>`

Opens the inspector, reads heap usage, closes it. No files.

| Option               | Default | Meaning                                                                    |
| -------------------- | ------- | -------------------------------------------------------------------------- |
| `--threshold <size>` | 2G      | Used-heap size above which a full snapshot is reported as not recommended. |
| `--keep-open`        | off     | Leave the inspector open afterwards.                                       |

```
pid 41213 on deploy@10.0.0.5  (v18.20.4, up 6h 12m)
heap used   1.3 GB
heap total  1.5 GB
rss         1.9 GB
full snapshot: ok (under the 2.0 GB threshold); expect a 1.3 GB to 2.6 GB file
inspector: closed
```

### `heap <pid>`

Full heap snapshot, streamed to `<out>/<host>-<pid>-<timestamp>.heapsnapshot`. **The target
pauses for the duration and its memory roughly doubles while V8 serialises.** On a remote host
you are asked to confirm unless `--yes`.

| Option               | Default | Meaning                                                                         |
| -------------------- | ------- | ------------------------------------------------------------------------------- |
| `--out <dir>`        | `.`     | Output directory, created if needed.                                            |
| `--threshold <size>` | 2G      | Refuse when the used heap is larger, exit code 3.                               |
| `--force`            | off     | Snapshot even above the threshold.                                              |
| `--keep-partial`     | off     | Keep the partial file if the target dies mid-capture (DevTools cannot load it). |
| `--keep-open`        | off     | Leave the inspector open afterwards.                                            |

Sizes accept `2G`, `512M`, `32768`. Measured: a 386 MB heap produced a 688 MB file in 36 s
locally. Over ssh the tunnel is the limit and **the target stays paused for the whole
transfer**: a 316 MB snapshot from a production IMAP worker took 1 m 44 s before tunnel
compression was made the default. Snapshot JSON compresses several-fold, so keep compression
on and prefer `heap-sample` when the heap is large or the link is slow.

### `cpu <pid>`

Sampling CPU profile over a time window, written to `.cpuprofile`. Low overhead, the process
keeps serving. Ctrl-C ends the window early and still writes the profile; a second Ctrl-C
aborts.

| Option              | Default | Meaning                                                       |
| ------------------- | ------- | ------------------------------------------------------------- |
| `--duration <time>` | 30s     | Window length: `45s`, `2m`, `1500ms`, or bare seconds.        |
| `--interval <us>`   | 1000    | Sampling interval in microseconds. Lower is finer and larger. |
| `--out <dir>`       | `.`     | Output directory.                                             |
| `--keep-open`       | off     | Leave the inspector open afterwards.                          |

### `heap-sample <pid>`

Allocation sampling over a time window, written to `.heapprofile`: which functions allocated
how many bytes. The first tool for a suspected leak on a heap too big to snapshot. Low
overhead, no pause, safe to run for minutes. Ctrl-C behaves as for `cpu`.

| Option                        | Default | Meaning                                                            |
| ----------------------------- | ------- | ------------------------------------------------------------------ |
| `--duration <time>`           | 60s     | Window length.                                                     |
| `--sampling-interval <bytes>` | 32768   | Average bytes between samples. Lower is more precise and costlier. |
| `--out <dir>`                 | `.`     | Output directory.                                                  |
| `--keep-open`                 | off     | Leave the inspector open afterwards.                               |

### `detach <pid>`

Closes an inspector left open by `--keep-open`, an interrupted run, or a manual `kill -USR1`.
Refuses if the port belongs to a different pid. Takes the global options only.

### `summarize <file>`

| Option      | Default | Meaning       |
| ----------- | ------- | ------------- |
| `--top <n>` | 30      | Rows to show. |

- `.heapsnapshot`: classes by count and shallow size, the same numbers as DevTools Memory >
  Summary. Streams the file, so multi-gigabyte snapshots work; about one gigabyte per minute
  (a 688 MB file took 11 s). Retained sizes and retainer paths still need DevTools.
- `.cpuprofile`: functions by self time with total time and percentage.
- `.heapprofile`: functions by sampled bytes allocated.

```
CLASS                COUNT  SHALLOW      %
---------------  ---------  -------  -----
Order            2,000,000   107 MB  30.0%
(array)            401,029  85.4 MB  24.0%
Array            2,400,159  73.2 MB  20.6%
(string)         2,812,139  69.2 MB  19.4%
Customer           400,000  18.3 MB   5.1%
```

### `diff <a.heapsnapshot> <b.heapsnapshot>`

| Option      | Default | Meaning                                               |
| ----------- | ------- | ----------------------------------------------------- |
| `--top <n>` | 30      | Rows to show, sorted by absolute shallow-size change. |

Take a snapshot, wait a few minutes while the leak accumulates, take another, and diff: the
classes whose count keeps climbing are the leak.

### Fleet

One inventory file describes every host, so commands can address a role or a group instead of a
single `--host`. Connectivity is deliberately **not** in this file: hostnames, users, ports, keys
and jump hosts stay in `~/.ssh/config`, and a host's key here _is_ the ssh destination, so the two
cannot drift apart. The file adds only what ssh cannot express.

```sh
node-prof-cli fleet init                      # scaffold from ~/.ssh/config
node-prof-cli fleet lint                      # check it
node-prof-cli fleet hosts --hosts imap,sqlite # see the blast radius
```

```json
{
  "version": 1,
  "defaults": { "user": "deploy", "concurrency": 8, "inspectorPort": 9229 },
  "roles": {
    "imap": { "apps": ["imap-993", "imap-2993"], "ecosystem": "ecosystem-imap.json" },
    "sqlite": { "apps": ["sqlite", "sqlite-bree", "sqlite-worker"] },
    "mongo": { "capture": false }
  },
  "hosts": {
    "imap-dp-dv-co": { "roles": ["imap"], "dc": "dp-dv-co" },
    "sqlite-dp-dv-co": { "roles": ["sqlite"], "dc": "dp-dv-co" },
    "imap-eu-1": { "roles": ["imap"], "dc": "eu-1", "ssh": "deploy@10.1.2.3" }
  },
  "groups": { "node": ["imap", "sqlite"], "storage": ["sqlite", "mongo"] }
}
```

`roles[].apps` is what a host is expected to be running, which is what later makes
"declared config vs what is actually running" checkable. `capture: false` marks hosts that belong
in the inventory for context but must never be signalled or profiled. `ssh` is the escape hatch for
a host with no alias yet. Values merge host -> role -> `defaults`, and arrays are unioned.

**Selectors** for `--hosts`, comma separated to union, with a leading `-` to exclude:

| Selector               | Meaning                                    |
| ---------------------- | ------------------------------------------ |
| `all`                  | Every host in the file                     |
| `imap`                 | A group, role or host name                 |
| `role:imap`            | Only a role (use when a name is ambiguous) |
| `group:node`           | Only a group                               |
| `host:imap-eu-1`       | One host                                   |
| `dc:dp-dv-co`          | Everything in one datacenter               |
| `node,-mongo-dp-dv-co` | A group minus one host                     |

A selector that matches nothing, or matches two namespaces at once, is an error rather than a
guess. `fleet hosts` resolves a selector without contacting anything, so you can always answer
"which machines will this touch?" first.

### `fleet ps`

`pm2 jlist` and `ps` across every host a selector resolves to, merged into one table. Read-only by
construction: no signals, no tunnels and no inspector probe, so it is safe to point at the whole
fleet. Use the single-host [`ps`](#ps) when you need to know which pid holds the inspector.

```sh
node-prof-cli fleet ps --hosts imap,sqlite
```

```
HOST             NAME      ID      PID     RSS  STATUS  RESTARTS  UPTIME
---------------  --------  --  -------  ------  ------  --------  -------
imap-dp-dv-co    imap-993   4  4050706  842 MB  online        35   1h 30m
sqlite-dp-dv-co  sqlite     1  4115562  2.3 GB  online         5   3m 49s

2/2 host(s) reached, 24 process(es)

most restarts:
  imap-dp-dv-co/imap-993 35
```

An unreachable host is a reported outcome, not a failed run: the command still exits `0`, lists
what it did reach, and prints the rest under `not reached`. A host that was never contacted is
never reported as missing a process, because nothing is known about what runs on it.

When a role declares `apps`, anything expected but absent is listed under
`expected by the fleet file but not running`. Filling in `roles[].apps` is what turns that from an
empty check into a useful one.

Fleet commands share one ssh connection per host (`ControlMaster`), so a fan-out pays one handshake
and one MFA prompt per host rather than one per call, and drops the shared connection when the
command ends. The capture commands deliberately do not multiplex: they open a long-lived `-L`
tunnel over the same connection, and tearing that connection down would take the tunnel with it.
`--no-multiplex` turns sharing off if your ssh setup dislikes it.

`fleet init` infers a role from the alias prefix (`imap-dp-dv-co` -> `imap`) and a datacenter from
the rest, and it writes the result for you to review rather than inferring at run time. Aliases it
cannot classify are written with `"roles": []` and listed, and ssh entries with no `HostName` or
`User` are skipped. `fleet lint` exits non-zero on errors; warnings alone still exit `0`.

### Probes: `fleet probes`, `fleet run`

A probe is a small **read-only** shell script the CLI runs on every host it applies to, so a health
check that was a pasted ssh command becomes `fleet run <probe>`. Built-in probes live in
[`probes/`](probes/); your own go in a directory passed with `--probes`.

```sh
node-prof-cli fleet probes                          # what exists, and how many hosts each applies to
node-prof-cli fleet run pm2-exits --hosts imap,api  # crash loops: pm2 exits per hour and by signal
node-prof-cli fleet run node-limits --param app=api # node_args and memory limits pm2 really runs with
node-prof-cli fleet run host-memory --hosts mongo   # memory, swap, live paging, memory pressure
```

Built in: `pm2-exits`, `node-limits`, `cron-pm2`, `host-memory`, and `kernel-oom` (needs sudo).

```
== imap-dp-dv-co (imap) 1.4 s ==
# exits per hour (host time), newest last
      9 2026-11-04T11
     24 2026-11-04T12
...
# exits by signal
     52 via signal [SIGABRT]

2/2 host(s) ran pm2-exits
```

- **Read-only by construction.** Every probe declares `# mutates: false`, and the loader also scans the
  script for obvious changes (`rm`, `kill`, `pm2 restart`, `systemctl restart`, writes to files, ...)
  and refuses the whole probe directory if one looks like it changes state. It is a scan, not a
  sandbox: read a probe before you add it.
- **Sudo is yours.** A probe marked `# needs: sudo` is never run. `fleet run` prints the exact
  `ssh host -- sudo sh -c '...'` line for each host and exits `3`.
- **Parameters are not spliced into scripts.** `--param name=value` is checked against a narrow
  pattern (letters, digits and `_ . : @ / -`, up to 64) and handed to the script as a quoted
  environment variable, `PROBE_<NAME>`.
- **Partial results.** An unreachable host is listed under its name and the run still exits `0`. A
  non-zero exit from the script is shown, not treated as failure (`grep` exits 1 when it finds
  nothing). Output is capped at 256 KB per stream per host.
- **Where it runs.** Probes run on hosts marked `capture: false` (mongo, redis) too: that flag only
  protects against signalling processes. The script is sent as `sh -c '<script>'`, so a command inside
  it that reads stdin cannot swallow the rest of the script.

A probe file starts with its metadata as comments:

```sh
#!/bin/sh
# probe: pm2-exits
# summary: pm2 process exits per hour and by signal
# roles: node            # role, group or selector terms; "all" for every host; -x excludes
# mutates: false         # required
# timeout: 30s           # optional, up to 2m
# param: app optional    # optional, repeatable; "required" or "optional"
# needs: sudo            # optional; the CLI will not run it
# shell: bash            # optional; default sh
```

### Crash reports: `fetch reports`, `summarize report.*.json`

Start a Node process with `--report-on-fatalerror --report-directory=/var/tmp/node-reports` and Node
writes a JSON report when it dies of a fatal error such as a full heap, including the cases where
the process dies in native code and the log shows only a C++ stack. `fetch reports` copies the
newest ones to your machine and `summarize` reads them.

```sh
node-prof-cli fetch reports --hosts api,imap --last 3 --out ./reports
node-prof-cli summarize reports/imap-dp-dv-co-report.20261104.164821.208257.0.001.json
```

```
Allocation failed - JavaScript heap out of memory (OOMError)
heap used   1.9 GB of a 2.0 GB limit (93%)  [default limit]

HEAP SPACE                  USED      %
large_object_space        1.3 GB  70.0%
old_space                 603 MB  30.8%
...
JavaScript stack: none
native frames (after the failure handler):
  v8::internal::JsonParser<unsigned short>::BuildJsonArray()
  v8::internal::Builtin_JsonParse(...)

- 70% of the used heap (1370 MB) is in large-object space: a few very large strings or arrays ...
- No --max-old-space-size in the command line or NODE_OPTIONS: the default limit (2096 MB) applied.
```

- `fetch reports` takes `--host user@host` or a fleet selector (`--hosts`), `--last <n>` (default 3
  per host), `--remote-dir` (default `/var/tmp/node-reports`) and `--out` (default `./reports`).
  Nothing is written on the host. A report that was already fetched is kept, not downloaded again.
- **Reports contain the process's environment variables** (database passwords included) and its
  network details. The copies are written mode `0600`, and `summarize` never prints them: only
  heap, resource and stack fields are read, plus the value of `NODE_OPTIONS`. Do not attach a raw
  report to a ticket or paste it into a chat.
- An empty JavaScript stack means the process died inside native code (the usual case for a
  `JSON.parse` of something huge). The heap-space table and the native frames are then the evidence.

## Output files

`<host>-<pid>-<YYYY-MM-DDTHH-mm-ss>.<ext>` in `--out`. The host label is the ssh host without
the `user@` part, or `local`.

| File            | Open with                                                                                            |
| --------------- | ---------------------------------------------------------------------------------------------------- |
| `.heapsnapshot` | Chrome DevTools > Memory > Load; VS Code (open the file); `summarize`, `diff`                        |
| `.cpuprofile`   | Chrome DevTools > Performance > Load; VS Code; [speedscope](https://www.speedscope.app); `summarize` |
| `.heapprofile`  | Chrome DevTools > Memory > Load (shows as an allocation sampling profile); `summarize`               |

With `--json`, every capture command prints one object: `file`, `bytes`, `elapsedMs`, `pid`,
`host`, capture-specific numbers, and `inspector: {opened, closed, detail}`.

## Guide

The same text as `node-prof-cli guide`.

**What it does.** Sends SIGUSR1 so Node opens its inspector on 127.0.0.1:9229, connects over
the DevTools protocol (through an ssh port forward for remote hosts), captures, streams the
result to your machine, then closes the inspector. Nothing is written on the server and nothing
is installed there.

**1. Find the process.** `node-prof-cli ps --host deploy@app1`. pm2 in cluster mode runs one
app name as many pids, one per instance. Pick one worker pid. Never target the pm2 daemon; the
tool refuses it anyway.

**2. Use the right user.** Signals must come from the user that owns the process. On Forward
Email hosts that is `deploy`, not `devops`: `--host deploy@1.2.3.4`. Aliases, keys, jump hosts
and MFA come from your `~/.ssh/config`.

**3. Signals: what is safe.** SIGUSR1 opens the inspector and affects nothing else. SIGUSR2 is
unbound in this fleet and only useful with `--heapsnapshot-signal`. SIGHUP, SIGTERM and SIGINT
trigger graceful shutdown (`@ladjs/graceful`); never use them as a profiling trigger. Never
signal a non-Node pid by hand: SIGUSR1 terminates a process that has no handler. The tool checks
the executable before every signal.

**4. Which capture, when.**

| Situation                                | Use                        | Cost to the process                                                                                  |
| ---------------------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------- |
| First look                               | `stats`                    | none                                                                                                 |
| Suspected leak, especially on a big heap | `heap-sample` for minutes  | low, no pause                                                                                        |
| Latency or CPU spikes                    | `cpu` for 30 to 60 s       | low, no pause                                                                                        |
| Heap under the threshold, need retainers | `heap`, twice, then `diff` | pauses the event loop, memory roughly doubles, can trip `max_memory_restart`, minutes for tens of GB |

**5. Memory and disk.** Nothing goes to the remote `/tmp` (a 2 GB tmpfs on these hosts). Files
land in `--out` on your machine; expect 1 to 2x the used heap for a snapshot. Analysis streams
the file and needs little RAM.

**6. Timing.** `pm2 reload all` runs daily at 01:00 America/Chicago and recycles every pid; a
capture in flight then dies with "target disconnected". Avoid that window. A long capture can
make the 10-minute pm2 health check complain; silence it first with
`sudo touch /run/forwardemail-pm2-maintenance` and remove the file afterwards. `pm2 jlist`
`restart_time` tells you whether the target restarted during a capture.

**7. Closing the inspector.** Done automatically after each run unless `--keep-open`. If it
cannot be closed the port stays bound on 127.0.0.1 only; run `node-prof-cli detach <pid>` later,
or the nightly reload clears it.

**8. Worker threads.** Bree jobs run in `worker_threads`. Workers are separate inspector targets
and are not captured yet; a capture of the main thread shows the parent only.

**9. Docker / self-hosted.** `docker kill -s USR1 <container>`, publish 9229 on 127.0.0.1 of the
host, then `--host <docker host> --port 9229`. Not automated in v1.

**10. Troubleshooting.**

| Message                | Meaning                                                           |
| ---------------------- | ----------------------------------------------------------------- |
| pid not found          | wrong host, or the process restarted; run `ps` again              |
| not a Node process     | the pid is something else; the signal was refused                 |
| permission denied      | signal as the owning user: `--host deploy@host`                   |
| port belongs to pid X  | another process holds 9229: `detach X`, or `--port`               |
| inspector did not open | `--disable-sigusr1`, or a custom `--inspect-port` (pass `--port`) |
| ssh tunnel failed      | check plain `ssh host` first; the ssh error is included           |
| target disconnected    | the process died or was reloaded mid-capture                      |
| needs Node 22          | the CLI itself needs Node 22+; targets need 18+                   |

## Tips

- Start with `stats`, then `heap-sample` or `cpu`. Reach for `heap` last, and only under the
  threshold.
- For a leak, two snapshots and `diff` beat one snapshot. Wait long enough between them for the
  growth to be visible in `stats`.
- Profile one cluster worker, not all of them; they run the same code. Under pm2, pick the one
  whose RESTARTS and RSS stand out.
- `--json` plus `jq` makes the outputs easy to script: `node-prof-cli stats 123 --json | jq .heapUsedBytes`.
- `summarize` is a first look. When a class stands out, load the snapshot in DevTools and use
  the Retainers pane to find who holds it.
- Keep captures out of the repository; the directory you pass to `--out` is the only thing
  written.
- If an ssh session asks for a passphrase or MFA, the prompt shows in your terminal as usual;
  the CLI waits.
- `--verbose` prints every step (signal sent, tunnel port, close result) when something looks
  off.

## Development

```sh
nvm use               # .nvmrc says 26
pnpm install
pnpm test             # 47 tests: protocol client, local and fake-ssh capture flows, analysers, fleet inventory, CLI
pnpm lint
pnpm format:fix
```

Tests never touch a real server: an executable `ssh` shim in a temp directory emulates
`ssh -N -L` as a local TCP proxy and `ssh host -- cmd` as `sh -c`, so the whole remote flow runs
against a fixture process spawned by the test. Each test file starts its fixture with a private
`--inspect-port`, so files run in parallel without colliding on 9229.

### Publishing

```sh
npm login
pnpm version patch    # or minor / major
pnpm publish          # runs lint, format check, and tests first
```

`pnpm pack:check` lists what ships: `src/`, the spec, this README, and the license.

## Notes and limits

- Only the main thread of a process is captured. Worker threads are a planned `--worker` option.
- `summarize` reports shallow sizes. Retained sizes need the dominator tree, which is DevTools'
  job.
- The inspector, while open, listens on 127.0.0.1 of the target host only. It is closed at the
  end of every run; `ps` shows if one is still open.
- `pm2 jlist` is looked up on PATH and at `$HOME/n/bin/pm2`; other install locations fall back
  to the plain `ps` listing.
