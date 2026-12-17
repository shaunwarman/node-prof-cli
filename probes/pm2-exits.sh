#!/bin/sh
# probe: pm2-exits
# summary: pm2 process exits per hour and by signal (SIGABRT or SIGTRAP = V8 fatal, often heap out of memory)
# roles: node
# mutates: false
# timeout: 30s
# param: app optional

# Reads the pm2 daemon log of the user running the probe. pm2 writes host-local
# timestamps. Rotated and compressed logs are included.
FILTER='App ['
[ -n "$PROBE_APP" ] && FILTER="App [$PROBE_APP"

LOGS=$(ls "$HOME"/.pm2/pm2.log* 2>/dev/null)
if [ -z "$LOGS" ]; then
  echo "no pm2.log under $HOME/.pm2 for this user"
  exit 0
fi

# shellcheck disable=SC2086
EXITS=$(zgrep -hF "$FILTER" $LOGS 2>/dev/null | grep ' exited ')
if [ -z "$EXITS" ]; then
  echo '(no exits recorded)'
  exit 0
fi

echo '# exits per hour (host time), newest last'
printf '%s\n' "$EXITS" | cut -c1-13 | sort | uniq -c | tail -48
echo
echo '# exits by signal'
printf '%s\n' "$EXITS" | grep -o 'via signal \[[A-Z0-9]*\]' | sort | uniq -c | sort -rn
