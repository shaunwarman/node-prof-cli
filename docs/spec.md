# node-prof-cli: design

## Goal

Take heap snapshots, CPU profiles, and allocation samples from a running Node process without
restarting it, changing its flags, or installing anything on the host, locally or over ssh, and
give operators a guide to doing it safely. Then let them get a first answer from the files
without opening DevTools.

## Why SIGUSR1 plus the DevTools protocol

Every Node process opens its inspector on SIGUSR1, on 127.0.0.1 only, with no startup flag.
Once open, the DevTools protocol offers exactly the three captures we want: `HeapProfiler.
takeHeapSnapshot` (streamed in chunks), `Profiler.start/stop`, and `HeapProfiler.startSampling/
stopSampling`, plus `Runtime.getHeapUsage` for the pre-flight check. The inspector is closed
again from inside the target with `Runtime.evaluate` and `require('inspector').close()`; the
DevTools command-line API supplies `require`, so this works on Node 18 (no
`process.getBuiltinModule`) as well as 20+, and for ESM apps. The socket drops before the
reply arrives, which the client treats as success and then re-checks the port.

Rejected alternatives:

- `--heapsnapshot-signal=SIGUSR2` writes the snapshot on the server, needs a restart to enable,
  and the servers' `/tmp` is a 2 GB tmpfs while heaps run to tens of GB.
- In-process agents (`heapdump`, `v8-profiler-next`) need a code change and a deploy.
- `scp` is unnecessary once nothing is written remotely; the snapshot flows through the tunnel
  straight to the local file. It stays the obvious hook for a future `fetch` of files produced
  by other means.

## Why the system ssh

Spawning the installed `ssh` means `~/.ssh/config`, agents, keys, jump hosts and MFA prompts
behave exactly as in a terminal, and the package has no crypto dependency. Remote commands are
one-liners (`ps`, `kill`, `pm2 jlist`); the inspector traffic uses `ssh -N -L` with a free local
port. ssh binds the local port only after authentication, so "the local port accepts" is the
readiness signal. Every tunnel is tracked and killed on exit. The forward runs with ssh
compression on by default: V8 serialises the snapshot on the target's main thread and the
process stays paused until the last chunk is sent, so a 316 MB snapshot over an uncompressed
tunnel stalled a production worker for 1 m 44 s. JSON compresses several-fold.

## Module map

| Module                        | Responsibility                                                               |
| ----------------------------- | ---------------------------------------------------------------------------- |
| `src/cli.js`                  | Node version gate, then hands off to `main.js`                               |
| `src/main.js`                 | Argument parsing, command handlers, rendering, exit codes                    |
| `src/config.js`               | Defaults, duration and size parsing, output naming                           |
| `src/format.js`               | Byte, time and table formatting; `--json` emission                           |
| `src/cdp.js`                  | Protocol client on the global WebSocket: calls, events, timeouts, disconnect |
| `src/inspector.js`            | discover (`/json/list`), open via SIGUSR1, identify the pid, close           |
| `src/remote/host.js`          | The `Remote` interface, `createHost`, shell quoting, signal errors           |
| `src/remote/local.js`         | `process.kill` and direct 127.0.0.1                                          |
| `src/remote/ssh.js`           | `ssh host -- cmd`, `kill -USR1`, tunnel                                      |
| `src/remote/tunnel.js`        | `ssh -N -L` lifecycle, free port, readiness polling, cleanup                 |
| `src/probes.js`               | probe files: header parsing, read-only scan, params, host selection, command |
| `src/procs.js`                | `pm2 jlist` and `ps` parsing, the is-it-Node check that gates every signal   |
| `src/capture/*.js`            | heap (streamed to disk), cpu, sample, stats, abortable wait                  |
| `src/analyze/heapsnapshot.js` | streaming class aggregation, summarize, diff                                 |
| `src/analyze/cpuprofile.js`   | self and total time per function; allocation profile summary                 |
| `src/guide.js`                | the guide text, mirrored in the README                                       |

## The capture flow

1. `createHost` (local or ssh). Never adds ControlMaster options; the user's config applies.
2. `requireNodePid`: `ps -o pid=,user=,rss=,etime=,comm=,args= -p <pid>`. Missing means not
   found. An executable that is not `node` means refuse; SIGUSR1 kills processes without a
   handler. The pm2 daemon is refused by its command line.
3. `openInspectorPort`: direct locally; the tunnel remotely.
4. `discover` through the endpoint. Already open: connect and `identify` (evaluate
   `process.pid` in the target; `/json/list` titles are unreliable because pm2 rewrites them).
   Wrong pid means the port belongs to another process; say which and stop. Closed: send
   SIGUSR1, poll for up to 5 s, then identify. Remember whether this run opened it.
5. `heap` only: `Runtime.getHeapUsage`; above the threshold without `--force` exit 3. Remote
   without `--yes`: one confirmation naming the pause and the memory doubling.
6. Capture. Heap chunks go to a file write stream as they arrive; the request uses an
   inactivity timeout reset by every chunk or progress event rather than an absolute one. cpu
   and heap-sample wait on an abortable timer so Ctrl-C ends the window and still writes.
7. Target death mid-capture: the socket closes, pending calls reject with "target
   disconnected", the partial snapshot is deleted unless `--keep-partial`.
8. Close unless `--keep-open` or the inspector was already open before this run, then
   re-discover once and warn if it still answers. Close never throws.
9. Always close the session and the tunnel. Print path, size, elapsed, next steps.

## Heap snapshot streaming parser

Snapshots are JSON with keys in a fixed order: `snapshot`, `nodes`, `edges`, `trace_function_
infos`, `trace_tree`, `samples`, `locations`, `strings`. `nodes` is a flat int array with
`meta.node_fields.length` ints per node; `type` indexes `meta.node_types[0]` and `name` indexes
`strings`, which arrives last. Files exceed what `JSON.parse` or a single string can hold, so
`SnapshotParser` is a character state machine over decoded chunks: it captures and parses the
small `snapshot` object for the field layout, folds `nodes` into `(type, name) -> {count, size}`
as the ints stream by (a digit run is carried across chunk boundaries), skips the other arrays
by bracket depth with string-escape awareness, and keeps only the `strings` entries whose index
names a class it saw. Memory is proportional to distinct classes. Measured: 688 MB in 11 s on a
laptop, about one gigabyte per minute. Class naming follows DevTools' Summary view: named types
keep their name (closures get `()`), the rest collapse to `(string)`, `(array)`, `(compiled
code)`, `(system)`, `(object shape)` and so on. Retained sizes and dominators are out of scope.

## CPU profile summary

Self time per node is the sum of `timeDeltas[i + 1]` for every sample that hit the node (the
last sample runs to `endTime`); `hitCount` is the fallback for profiles without samples. Total
time is a post-order sum over `children`. Rows aggregate by function name, URL and line.

## Testing without a server

An executable `ssh` shim runs `test/fixtures/fake-ssh.js`, which implements `-N -L L:R host` as
a local TCP proxy and `host -- cmd` as `sh -c` locally, and exits 255 for a known bad host. The
capture tests spawn `test/fixtures/target.js` with a private `--inspect-port`, so SIGUSR1
opens on a per-file port and test files run in parallel. The protocol client and the close path
are tested against in-process `ws` servers (the only devDependency beyond lint tooling); the
analysers against hand-written snapshots and profiles with known numbers plus the real captures.

## Production facts that shaped defaults

- pm2 cluster with `instances: max`: one app name, many pids; `pm2 jlist` is the enumeration.
- Processes run as `deploy`; ansible runs as `devops`. Signals must come from the owner.
- SIGHUP is bound to graceful shutdown; SIGUSR1 and SIGUSR2 are free.
- `/tmp` is a 2 GB tmpfs; `max_memory_restart` is 8 to 80 GB per app; the default full-snapshot
  threshold is 2 GB of used heap.
- `pm2 reload all` at 01:00 America/Chicago; a 10-minute health check silenced by
  `/run/forwardemail-pm2-maintenance`.
- Node 18.20.4 in production; the CLI itself needs Node 22 for the built-in WebSocket.

## Roadmap

- `--worker <n>`: attach to `worker_threads` targets through the `NodeWorker` domain (Bree jobs).
- Dropped: `--maintenance-marker`. The pm2 health check only alerts on stopped or errored processes and an open inspector does not trip it; see `docs/plan-fleet-check.md`.
- `--pm2 <path>` for non-standard pm2 locations.
- `fetch`: scp files produced by `--heapsnapshot-signal` or `--cpu-prof` on hosts that use them.
- Retained-size summary once a dominator-tree pass is worth its cost.
