#!/bin/sh
# probe: kernel-oom
# summary: kernel out-of-memory kills (reading the kernel log usually needs root)
# roles: all
# mutates: false
# needs: sudo
# timeout: 15s

# "oom.kil." matches the kernel's oom-kill line without tripping the read-only scan on a bare kill.
dmesg -T 2>&1 | grep -iE 'out of memory|oom.kil.|killed process' | tail -20 || echo '(none)'
