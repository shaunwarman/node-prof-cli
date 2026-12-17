#!/bin/sh
# probe: node-limits
# summary: default V8 heap limit, and the node_args and memory limits pm2 really runs with
# roles: node
# mutates: false
# timeout: 30s
# param: app optional

PM2=pm2
command -v pm2 >/dev/null 2>&1 || PM2="$HOME/n/bin/pm2"
NODE=node
command -v node >/dev/null 2>&1 || NODE="$HOME/n/bin/node"

echo '# default V8 heap limit for this host and Node build (used when no --max-old-space-size is set)'
"$NODE" -e 'const v8 = require("v8"); console.log(process.version, Math.round(v8.getHeapStatistics().heap_size_limit / 2 ** 20) + " MB")' 2>&1

echo
echo '# pm2 apps: what the running config really has (changing node_args needs a full restart of the app, not a reload)'
JS=$(cat <<'SNIPPET'
let text = '';
process.stdin.on('data', (chunk) => { text += chunk; }).on('end', () => {
  const start = text.indexOf('\n[') >= 0 ? text.indexOf('\n[') + 1 : text.indexOf('[');
  const only = process.env.PROBE_APP;
  const list = JSON.parse(text.slice(start)).filter((e) => e.pm2_env && (!only || e.name === only));
  const groups = new Map();
  for (const e of list) {
    const env = e.pm2_env;
    const args = [].concat(env.node_args || []).join(' ') || '(none)';
    const key = [e.name, args, env.max_memory_restart || '(unset)', env.instances ?? '?'].join('\t');
    groups.set(key, [...(groups.get(key) || []), e.pm_id]);
  }
  console.log(['NAME', 'NODE_ARGS', 'MAX_MEMORY_RESTART', 'INSTANCES', 'PM_IDS'].join('\t'));
  for (const [key, ids] of groups) console.log(key + '\t' + ids.join(','));
});
SNIPPET
)
"$PM2" jlist 2>/dev/null | "$NODE" -e "$JS"
