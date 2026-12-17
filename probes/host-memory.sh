#!/bin/sh
# probe: host-memory
# summary: memory, swap, live paging and memory pressure on the host
# roles: all
# mutates: false
# timeout: 30s

echo '# memory (MiB)'
free -m
echo
echo '# paging, 5 one-second samples (si or so above 0 means live paging)'
vmstat 1 5
echo
echo '# memory pressure (PSI: some avg10 above a few percent = processes stalling on memory)'
if [ -r /proc/pressure/memory ]; then cat /proc/pressure/memory; else echo 'not available on this kernel'; fi
echo
echo '# swap devices'
cat /proc/swaps
echo
echo '# vm.swappiness'
cat /proc/sys/vm/swappiness
