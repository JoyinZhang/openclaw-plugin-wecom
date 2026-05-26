#!/usr/bin/env node
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { reconcileAgentExportsSandboxBinds } from "../wecom/workspace-template.js";

function parseArgs(argv) {
  const args = { config: null, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      args.dryRun = true;
    } else if (arg === "--config") {
      args.config = argv[i + 1] || null;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function defaultConfigPath() {
  if (process.env.OPENCLAW_CONFIG_PATH?.trim()) {
    return process.env.OPENCLAW_CONFIG_PATH.trim();
  }
  const stateDir = process.env.OPENCLAW_STATE_DIR?.trim() || join(process.env.HOME || homedir(), ".openclaw");
  return join(stateDir, "openclaw.json");
}

function printHelp() {
  console.log(`Usage: node scripts/reconcile-agent-exports.js [--config /path/openclaw.json] [--dry-run]

Reconciles WeCom dynamic-agent sandbox layout so every non-main agent uses:
  - OpenClaw core-managed rw /workspace from the agent workspace
  - dedicated /workspace/exports bind under the configured exports root
  - dedicated /workspace/imports bind under the agent workspace imports directory
  - shared skills mounted read-only outside /workspace/skills

The script also normalizes the sandbox defaults used for future dynamic agents.`);
}

function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}
`, "utf8");
  renameSync(tmpPath, filePath);
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    process.exit(0);
  }

  const configPath = resolve(args.config || defaultConfigPath());
  if (!existsSync(configPath)) {
    console.error(`Config file not found: ${configPath}`);
    process.exit(1);
  }

  const cfg = JSON.parse(readFileSync(configPath, "utf8"));
  const result = reconcileAgentExportsSandboxBinds(cfg);

  if (result.changed && !args.dryRun) {
    writeJsonAtomic(configPath, cfg);
  }

  if (result.changed) {
    const prefix = args.dryRun ? "Would reconcile agents" : "Reconciled agents";
    console.log(`${prefix}: ${result.updatedAgentIds.join(", ") || "(config defaults only)"}`);
    if (result.defaultsChanged) {
      console.log(args.dryRun ? "Would update sandbox defaults for dynamic-agent isolation." : "Updated sandbox defaults for dynamic-agent isolation.");
    }
  } else {
    console.log("No WeCom dynamic-agent sandbox changes needed.");
  }
} catch (err) {
  console.error(err?.message || String(err));
  process.exit(1);
}
