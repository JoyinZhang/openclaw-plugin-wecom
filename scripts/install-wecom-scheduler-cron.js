#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import path from "node:path";
import { installManagedSchedulerCron } from "../wecom/scheduler-cron.js";

function parseArgs(argv) {
  const args = { dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      args.dryRun = true;
    } else if (arg === "--schedule") {
      args.schedule = argv[i + 1] || "";
      i += 1;
    } else if (arg === "--repo-dir") {
      args.repoDir = argv[i + 1] || "";
      i += 1;
    } else if (arg === "--config-path") {
      args.configPath = argv[i + 1] || "";
      i += 1;
    } else if (arg === "--log-path") {
      args.logPath = argv[i + 1] || "";
      i += 1;
    } else if (arg === "--node-bin") {
      args.nodeBin = argv[i + 1] || "";
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function defaultRepoDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function printHelp() {
  console.log(`Usage: node scripts/install-wecom-scheduler-cron.js [--dry-run] [--schedule "*/2 * * * *"]

Installs the managed cron block that runs scripts/wecom-scheduler-tick.js.`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const result = await installManagedSchedulerCron({
    schedule: args.schedule || undefined,
    repoDir: args.repoDir || defaultRepoDir(),
    nodeBin: args.nodeBin || process.execPath || "/usr/bin/node",
    configPath: args.configPath || undefined,
    logPath: args.logPath || undefined,
    readCrontab: args.dryRun
      ? async () => ""
      : undefined,
    writeCrontab: args.dryRun
      ? async () => {}
      : undefined,
  });

  process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error?.stack || error?.message || String(error)}\n`);
  process.exit(1);
});
