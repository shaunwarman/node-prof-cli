#!/usr/bin/env node
/**
 * node-prof-cli command line.
 */

const major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
  process.stderr.write(
    `node-prof-cli needs Node 22 or newer to run (you have ${process.version}). ` +
      'Targets can be Node 18+.\n',
  );
  process.exit(1);
}

const { main } = await import('./main.js');
process.exitCode = await main(process.argv.slice(2));
