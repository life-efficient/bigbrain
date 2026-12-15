#!/usr/bin/env node

import { printHelp } from '../src/bigbrain/cli-help.js';

async function main() {
  try {
    const args = process.argv.slice(2);
    if (args.includes('--help') || args.includes('-h')) return printHelp();
    const { runCli } = await import('../src/bigbrain/cli.js');
    const exitCode = await runCli(args);
    if (Number.isInteger(exitCode)) process.exitCode = exitCode;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

await main();
