#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import vm from "node:vm";
import { runSchedulerTick } from "../wecom/scheduler-tick.js";
import { runSchedulerSandboxJob } from "../wecom/sandbox-job-runner.js";
import { wecomChannelPlugin } from "../wecom/channel-plugin.js";

function getConfigCandidates() {
  const home = homedir();
  const explicitConfig = String(process.env.OPENCLAW_CONFIG ?? process.env.OPENCLAW_CONFIG_PATH ?? "").trim();
  const stateDir = String(process.env.OPENCLAW_STATE_DIR ?? "").trim();
  return [
    explicitConfig,
    stateDir ? join(stateDir, "openclaw.json") : "",
    "/data/openclaw/state-root/openclaw.json",
    join(home, ".openclaw", "openclaw.json"),
  ].filter(Boolean);
}

function resolveConfigPath() {
  for (const candidate of getConfigCandidates()) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error("cannot locate openclaw.json");
}

function parseConfigFile(configPath) {
  const raw = readFileSync(configPath, "utf8");
  return vm.runInNewContext(`(${raw}\n)`, Object.create(null), { filename: configPath });
}

async function main() {
  const configPath = resolveConfigPath();
  const config = parseConfigFile(configPath);
  const summary = await runSchedulerTick({
    config,
    runJob: ({ job, paths, config: tickConfig }) =>
      runSchedulerSandboxJob({ config: tickConfig, job, paths }),
    sendText: wecomChannelPlugin.outbound.sendText,
    sendMedia: wecomChannelPlugin.outbound.sendMedia,
  });

  process.stdout.write(`${JSON.stringify({ ok: true, configPath, summary }, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error?.stack || error?.message || String(error)}\n`);
  process.exit(1);
});
