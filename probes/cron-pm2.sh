#!/bin/sh
# probe: cron-pm2
# summary: hand-added pm2 crontab lines and systemd timers that restart processes
# roles: node
# mutates: false
# timeout: 15s

# A scheduled "pm2 reload all" that Ansible does not manage is easy to miss and
# drops every connection to the host on each run.
echo "# crontab lines mentioning pm2, user $(id -un)"
crontab -l 2>/dev/null | grep -i pm2 || echo '(none)'
echo
echo '# systemd timers mentioning pm2'
systemctl list-timers --all --no-pager 2>/dev/null | grep -i pm2 || echo '(none)'
