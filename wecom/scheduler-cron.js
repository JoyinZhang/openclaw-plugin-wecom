import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const MANAGED_BLOCK_BEGIN = "# BEGIN OPENCLAW_WECOM_SCHEDULER";
const MANAGED_BLOCK_END = "# END OPENCLAW_WECOM_SCHEDULER";
const DEFAULT_CRON_SCHEDULE = "*/2 * * * *";
const DEFAULT_LOG_PATH = "/data/openclaw/scheduler/wecom-scheduler.log";
const DEFAULT_CONFIG_PATH = "/root/.openclaw/openclaw.json";

function normalizeString(value, fallback = "") {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function shellQuoteSingle(value) {
  const raw = String(value ?? "");
  return `'${raw.replace(/'/g, `'"'"'`)}'`;
}

async function defaultReadCrontab() {
  try {
    const result = await execFileAsync("crontab", ["-l"], { encoding: "utf8" });
    return result.stdout ?? "";
  } catch (error) {
    const stderr = typeof error?.stderr === "string" ? error.stderr : "";
    const stdout = typeof error?.stdout === "string" ? error.stdout : "";
    const message = `${error?.message ?? ""}\n${stdout}\n${stderr}`;
    if (String(error?.code) === "1" && /no crontab/i.test(message)) {
      return "";
    }
    throw error;
  }
}

async function defaultWriteCrontab(updatedCrontab) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "openclaw-wecom-cron-"));
  const tmpFile = path.join(tmpDir, "crontab");
  try {
    await writeFile(tmpFile, updatedCrontab, "utf8");
    await execFileAsync("crontab", [tmpFile], { encoding: "utf8" });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

export function buildSchedulerCronLine({
  schedule = DEFAULT_CRON_SCHEDULE,
  repoDir,
  nodeBin = process.execPath || "/usr/bin/node",
  configPath = DEFAULT_CONFIG_PATH,
  logPath = DEFAULT_LOG_PATH,
} = {}) {
  const resolvedRepoDir = normalizeString(repoDir);
  if (!resolvedRepoDir) {
    throw new Error("repoDir is required");
  }

  const scriptPath = `${resolvedRepoDir}/scripts/wecom-scheduler-tick.js`;
  return [
    normalizeString(schedule, DEFAULT_CRON_SCHEDULE),
    `OPENCLAW_CONFIG=${shellQuoteSingle(normalizeString(configPath, DEFAULT_CONFIG_PATH))}`,
    `cd ${shellQuoteSingle(resolvedRepoDir)}`,
    `&& ${shellQuoteSingle(normalizeString(nodeBin, "/usr/bin/node"))}`,
    shellQuoteSingle(scriptPath),
    `>> ${shellQuoteSingle(normalizeString(logPath, DEFAULT_LOG_PATH))} 2>&1`,
  ].join(" ");
}

export function upsertManagedCronBlock(existingCrontab = "", cronLine) {
  const lines = String(existingCrontab ?? "").replace(/\s+$/, "").split(/\r?\n/).filter(Boolean);
  const managedBlock = [MANAGED_BLOCK_BEGIN, cronLine, MANAGED_BLOCK_END];

  const beginIndex = lines.indexOf(MANAGED_BLOCK_BEGIN);
  const endIndex = lines.indexOf(MANAGED_BLOCK_END);
  if (beginIndex >= 0 && endIndex >= beginIndex) {
    const next = [...lines.slice(0, beginIndex), ...managedBlock, ...lines.slice(endIndex + 1)];
    return `${next.join("\n")}\n`;
  }

  const next = lines.length > 0 ? [...lines, ...managedBlock] : managedBlock;
  return `${next.join("\n")}\n`;
}

export async function installManagedSchedulerCron({
  schedule = DEFAULT_CRON_SCHEDULE,
  repoDir,
  nodeBin = process.execPath || "/usr/bin/node",
  configPath = DEFAULT_CONFIG_PATH,
  logPath = DEFAULT_LOG_PATH,
  readCrontab = defaultReadCrontab,
  writeCrontab = defaultWriteCrontab,
} = {}) {
  const cronLine = buildSchedulerCronLine({ schedule, repoDir, nodeBin, configPath, logPath });
  const currentCrontab = await readCrontab();
  const updatedCrontab = upsertManagedCronBlock(currentCrontab, cronLine);
  const changed = updatedCrontab !== String(currentCrontab ?? "");

  if (changed) {
    await writeCrontab(updatedCrontab);
  }

  return {
    changed,
    cronLine,
    currentCrontab,
    updatedCrontab,
  };
}

export const schedulerCronTesting = {
  shellQuoteSingle,
  MANAGED_BLOCK_BEGIN,
  MANAGED_BLOCK_END,
};
