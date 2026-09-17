/**
 * The preparation and safety guide, printed by `node-prof-cli guide` and
 * mirrored in the README. Keep the two in sync.
 */

export const GUIDE = `node-prof-cli guide: profiling a running Node process safely

WHAT IT DOES
  Sends SIGUSR1 to the process so Node opens its inspector on 127.0.0.1:9229,
  connects over the DevTools protocol (through an ssh port forward for remote
  hosts), captures what you asked for, streams the result to a file on YOUR
  machine, then closes the inspector. Nothing is written on the server and
  nothing is installed there. It needs: ssh access as the user that owns the
  process, and a Node 18+ target.

1. FIND THE PROCESS
  node-prof-cli ps --host deploy@app1
  pm2 in cluster mode runs one app name as many pids (one per instance). Pick
  ONE worker pid. Never target the pm2 daemon row; the tool refuses it anyway.
  Without pm2, ps lists every node process with its owner.
  Read the RESTARTS and UPTIME columns: instances much younger than their
  siblings with RSS climbing towards max_memory_restart are the ones to
  heap-sample first.

2. USE THE RIGHT USER
  Signals must come from the user that owns the process. On Forward Email
  hosts that is deploy, not devops:  --host deploy@1.2.3.4
  ssh aliases, keys, jump hosts and MFA come from your ~/.ssh/config.

3. SIGNALS: WHAT IS SAFE
  SIGUSR1  opens the inspector. Node handles it; nothing else is affected.
  SIGUSR2  unbound in this fleet; only useful with --heapsnapshot-signal.
  SIGHUP, SIGTERM, SIGINT trigger graceful shutdown (@ladjs/graceful). Never
  use them as a profiling trigger.
  Never signal a non-Node pid by hand: SIGUSR1 terminates a process that has
  no handler. The tool checks the executable before every signal.

4. WHICH CAPTURE, WHEN
  stats        first. Heap used/total, rss, uptime. Free.
  heap-sample  suspected leak, especially on a big heap. Samples allocations
               over a window (60 s default, minutes is fine). Low overhead, no
               pause. Shows WHICH FUNCTIONS allocate the growth.
  cpu          latency or CPU spikes. 30 to 60 s. Low overhead, no pause.
  heap         full snapshot. Only for heaps under the threshold (2 GB by
               default). It PAUSES the event loop for the duration, roughly
               DOUBLES the process memory while serialising, and can trip
               pm2's max_memory_restart. Tens of GB take many minutes.
               The pause lasts for the whole transfer: over ssh a 316 MB
               snapshot took 1m44s uncompressed. The tunnel is compressed by
               default, which shrinks JSON several-fold; keep it on.
               Two snapshots a few minutes apart + \`diff\` finds what grew.

5. MEMORY AND DISK
  Nothing goes to the remote /tmp (a 2 GB tmpfs on these hosts). Files land
  in --out on your machine; expect 1 to 2x the used heap for a snapshot.
  Analysis (summarize, diff) streams the file and needs little RAM.

6. TIMING
  pm2 reload all runs daily at 01:00 America/Chicago and recycles every pid;
  a capture in flight then dies with "target disconnected". Avoid that window.
  A long capture can make the 10-minute pm2 health check complain; silence it
  first:   sudo touch /run/forwardemail-pm2-maintenance
  and remove the file afterwards. \`pm2 jlist\` restart_time tells you whether
  the target restarted during a capture.

7. CLOSING THE INSPECTOR
  Done automatically after each run (unless --keep-open). If it cannot be
  closed the port stays bound on 127.0.0.1 only, never exposed; run
  node-prof-cli detach <pid> later, or the nightly reload clears it.

8. WORKER THREADS
  Bree jobs run in worker_threads. Workers are separate inspector targets and
  are not captured yet; a capture of the main thread shows the parent only.

9. DOCKER / SELF-HOSTED
  docker kill -s USR1 <container>, publish 9229 on 127.0.0.1 of the host, then
  run with --host <docker host> --port 9229. Not automated in v1.

10. READING RESULTS
  .heapsnapshot  Chrome DevTools > Memory > Load;  VS Code opens it directly
  .heapprofile   Chrome DevTools > Memory > Load (Allocation sampling)
  .cpuprofile    Chrome DevTools > Performance (or JavaScript Profiler) > Load,
                 VS Code, or https://speedscope.app
  node-prof-cli summarize <file>   quick top-N without opening DevTools
  node-prof-cli diff <a> <b>       what grew between two snapshots

11. TROUBLESHOOTING
  pid not found            wrong host, or the process restarted (ps again)
  not a Node process       the pid is something else; SIGUSR1 refused
  permission denied        signal as the owning user (--host deploy@host)
  port belongs to pid X    another process holds 9229: detach X, or --port
  inspector did not open   --disable-sigusr1, or a custom --inspect-port
  ssh tunnel failed        check plain ssh to the host first; see stderr
  target disconnected      the process died or was reloaded mid-capture
  Node too old             targets need Node 18+; the CLI itself needs 22+
`;
