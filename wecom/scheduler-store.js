import { chmod, chown, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { logger } from "../logger.js";
import {
  resolveAgentExportsDirLocal,
  resolveAgentImportsDirLocal,
  resolveAgentWorkspaceDirLocal,
  resolveSandboxOwner,
} from "./workspace-template.js";

const DEFAULT_SCHEDULER_ROOT = "/data/openclaw/scheduler";
const DEFAULT_NOTIFY_ON = ["failure"];
const DEFAULT_TIMEOUT_SEC = 600;
const MAX_TIMEOUT_SEC = 1800;
const MIN_INTERVAL_MINUTES = 5;
const JOB_ENTRY_ROOT = "/workspace/exports/jobs/";
// 限制单个任务脚本大小，避免模型将大文件写入 Agent exports。
const MAX_SCRIPT_BYTES = 64 * 1024;

function normalizeString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeArray(value) {
  return Array.isArray(value)
    ? value.map((entry) => normalizeString(entry)).filter(Boolean)
    : [];
}

function expandTilde(value) {
  if (!value.startsWith("~")) {
    return value;
  }
  return path.join(process.env.HOME || "/root", value.slice(1));
}

function resolveSchedulerRoot(config = {}) {
  const configured =
    normalizeString(config?.channels?.wecom?.schedulerRoot) ||
    normalizeString(process.env.WECOM_SCHEDULER_ROOT);
  return path.resolve(expandTilde(configured || DEFAULT_SCHEDULER_ROOT));
}

function validateJobId(jobId) {
  const normalized = normalizeString(jobId).toLowerCase();
  if (!/^[a-z0-9_-]{1,64}$/.test(normalized)) {
    throw new Error("jobId must match ^[a-z0-9_-]{1,64}$");
  }
  return normalized;
}

function parseCronNumber(raw, min, max, label) {
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value)) {
    throw new Error(`invalid ${label} value: ${raw}`);
  }
  if (value < min || value > max) {
    throw new Error(`${label} must be between ${min} and ${max}`);
  }
  return value;
}

function expandCronAtom(atom, min, max, label) {
  const trimmed = atom.trim();
  if (!trimmed) {
    throw new Error(`empty ${label} field`);
  }

  let base = trimmed;
  let step = 1;
  if (trimmed.includes("/")) {
    const parts = trimmed.split("/");
    if (parts.length !== 2) {
      throw new Error(`invalid ${label} step: ${trimmed}`);
    }
    base = parts[0];
    step = parseCronNumber(parts[1], 1, max - min + 1, `${label} step`);
  }

  let start = min;
  let end = max;
  if (base && base !== "*") {
    if (base.includes("-")) {
      const [rawStart, rawEnd] = base.split("-");
      start = parseCronNumber(rawStart, min, max, `${label} start`);
      end = parseCronNumber(rawEnd, min, max, `${label} end`);
      if (end < start) {
        throw new Error(`invalid ${label} range: ${trimmed}`);
      }
    } else {
      start = parseCronNumber(base, min, max, label);
      end = start;
    }
  }

  const values = [];
  for (let current = start; current <= end; current += step) {
    values.push(current);
  }
  return values;
}

function parseCronField(field, min, max, label, options = {}) {
  const raw = normalizeString(field);
  if (!raw) {
    throw new Error(`missing ${label} field`);
  }

  const values = new Set();
  for (const atom of raw.split(",")) {
    for (const value of expandCronAtom(atom, min, max, label)) {
      if (label === "day-of-week" && value === 7) {
        values.add(0);
      } else {
        values.add(value);
      }
    }
  }

  return {
    any: raw === "*",
    values,
    raw,
    ...options,
  };
}

function parseCronExpression(schedule) {
  const parts = normalizeString(schedule).split(/\s+/).filter(Boolean);
  if (parts.length !== 5) {
    throw new Error("schedule must be a 5-field cron expression");
  }

  return {
    minute: parseCronField(parts[0], 0, 59, "minute"),
    hour: parseCronField(parts[1], 0, 23, "hour"),
    dayOfMonth: parseCronField(parts[2], 1, 31, "day-of-month"),
    month: parseCronField(parts[3], 1, 12, "month"),
    dayOfWeek: parseCronField(parts[4], 0, 7, "day-of-week"),
  };
}

function matchesField(field, value) {
  return field.values.has(value);
}

function matchesCron(parsed, date) {
  if (!matchesField(parsed.minute, date.getMinutes())) {
    return false;
  }
  if (!matchesField(parsed.hour, date.getHours())) {
    return false;
  }
  if (!matchesField(parsed.month, date.getMonth() + 1)) {
    return false;
  }

  const dayOfMonthMatch = matchesField(parsed.dayOfMonth, date.getDate());
  const dayOfWeekMatch = matchesField(parsed.dayOfWeek, date.getDay());

  if (parsed.dayOfMonth.any && parsed.dayOfWeek.any) {
    return dayOfMonthMatch && dayOfWeekMatch;
  }
  if (parsed.dayOfMonth.any) {
    return dayOfWeekMatch;
  }
  if (parsed.dayOfWeek.any) {
    return dayOfMonthMatch;
  }
  return dayOfMonthMatch || dayOfWeekMatch;
}

function computeNextRun(parsed, now) {
  const candidate = new Date(now.getTime());
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);

  for (let index = 0; index < 366 * 24 * 60; index += 1) {
    if (matchesCron(parsed, candidate)) {
      return candidate;
    }
    candidate.setMinutes(candidate.getMinutes() + 1);
  }

  throw new Error("schedule does not produce a run within 366 days");
}

function validateMinimumInterval(schedule, parsed) {
  const first = computeNextRun(parsed, new Date("2026-01-01T00:00:00Z"));
  const second = computeNextRun(parsed, first);
  const intervalMinutes = Math.round((second.getTime() - first.getTime()) / 60000);
  if (intervalMinutes < MIN_INTERVAL_MINUTES) {
    throw new Error(`minimum supported interval is ${MIN_INTERVAL_MINUTES} minutes`);
  }
  return schedule;
}

function normalizeNotifyOn(value) {
  if (!Array.isArray(value)) {
    return [...DEFAULT_NOTIFY_ON];
  }
  return [...new Set(normalizeArray(value))];
}

function normalizeTimeoutSec(value) {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_TIMEOUT_SEC;
  }
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > MAX_TIMEOUT_SEC) {
    throw new Error(`timeoutSec must be between 1 and ${MAX_TIMEOUT_SEC}`);
  }
  return parsed;
}

function ensureAgentId(agentId) {
  const normalized = normalizeString(agentId).toLowerCase();
  if (!normalized) {
    throw new Error("agentId is required");
  }
  return normalized;
}

function resolveJobPaths({ config, agentId, jobId }) {
  const schedulerRoot = resolveSchedulerRoot(config);
  const jobsDir = path.join(schedulerRoot, "jobs", agentId);
  const jobFilePath = path.join(jobsDir, `${jobId}.json`);
  return { schedulerRoot, jobsDir, jobFilePath };
}

async function writeJsonFile(filePath, payload) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

async function readJsonFile(filePath) {
  const raw = await readFile(filePath, "utf8");
  return JSON.parse(raw);
}

export function resolveHostPathFromContainerPath({ containerPath, workspaceDir, exportsDir, importsDir }) {
  const normalized = path.posix.normalize(normalizeString(containerPath));
  if (!normalized.startsWith("/workspace/")) {
    throw new Error(`unsupported container path: ${containerPath}`);
  }

  if (normalized === "/workspace/exports" || normalized.startsWith("/workspace/exports/")) {
    const relativePath = normalized.replace(/^\/workspace\/exports\/?/, "");
    return path.join(exportsDir, relativePath);
  }
  if (normalized === "/workspace/imports" || normalized.startsWith("/workspace/imports/")) {
    const relativePath = normalized.replace(/^\/workspace\/imports\/?/, "");
    return path.join(importsDir, relativePath);
  }

  const relativePath = normalized.replace(/^\/workspace\/?/, "");
  return path.join(workspaceDir, relativePath);
}

/** 校验周期或一次性时间，并计算首次执行时间。 */
function resolveJobTiming(input, now) {
  const schedule = normalizeString(input?.schedule);
  const runAtInput = normalizeString(input?.runAt);
  if (Boolean(schedule) === Boolean(runAtInput)) {
    throw new Error("exactly one of schedule or runAt is required");
  }

  if (schedule) {
    const parsedCron = parseCronExpression(schedule);
    validateMinimumInterval(schedule, parsedCron);
    return {
      schedule,
      nextRunAt: computeNextRun(parsedCron, now).toISOString(),
    };
  }

  const runAtDate = new Date(runAtInput);
  if (!Number.isFinite(runAtDate.getTime())) {
    throw new Error("runAt must be a valid date-time");
  }
  if (runAtDate.getTime() <= now.getTime()) {
    throw new Error("runAt must be in the future");
  }
  const runAt = runAtDate.toISOString();
  return { runAt, nextRunAt: runAt };
}

/** 校验消息或脚本内容，并返回任务类型。 */
function resolveJobContent(input, jobId) {
  const message = normalizeString(input?.message);
  const script = typeof input?.script === "string" ? input.script : "";
  const hasMessage = Boolean(message);
  const hasScript = Boolean(script.trim());
  if (hasMessage === hasScript) {
    throw new Error("exactly one of message or script is required");
  }
  if (hasScript && Buffer.byteLength(script, "utf8") > MAX_SCRIPT_BYTES) {
    throw new Error(`script must not exceed ${MAX_SCRIPT_BYTES} bytes`);
  }
  return hasMessage
    ? { kind: "message", message }
    : { kind: "script", script, entry: `${JOB_ENTRY_ROOT}${jobId}/run.sh` };
}

/** 将脚本写入当前 Agent 的固定 exports 路径，并只调整该任务目录和文件的权限。 */
async function writeJobScript({ config, agentId, jobId, script }) {
  const jobDirectory = path.join(resolveAgentExportsDirLocal(agentId, config), "jobs", jobId);
  const scriptPath = path.join(jobDirectory, "run.sh");
  const owner = resolveSandboxOwner(config);
  await mkdir(jobDirectory, { recursive: true, mode: 0o700 });
  await writeFile(scriptPath, script, { encoding: "utf8", mode: 0o700 });
  await chmod(jobDirectory, 0o700);
  await chmod(scriptPath, 0o700);
  await chown(jobDirectory, owner.uid, owner.gid);
  await chown(scriptPath, owner.uid, owner.gid);
}

export async function createJob(input, ctx) {
  const agentId = ensureAgentId(ctx?.agentId);
  const jobId = validateJobId(input?.jobId);
  const now = ctx?.now instanceof Date ? ctx.now : new Date();
  const timing = resolveJobTiming(input, now);
  const content = resolveJobContent(input, jobId);
  const createdAt = now.toISOString();

  if (content.kind === "script") {
    await writeJobScript({
      config: ctx?.config,
      agentId,
      jobId,
      script: content.script,
    });
  }

  const job = {
    jobId,
    agentId,
    accountId: normalizeString(ctx?.accountId) || "default",
    enabled: input?.enabled !== false,
    ...timing,
    ...(content.kind === "message"
      ? { kind: content.kind, message: content.message }
      : { kind: content.kind, entry: content.entry }),
    timezone: normalizeString(input?.timezone) || "Asia/Shanghai",
    timeoutSec: normalizeTimeoutSec(input?.timeoutSec),
    maxConcurrency: 1,
    notifyOn: normalizeNotifyOn(input?.notifyOn),
    notifyTarget: normalizeString(input?.notifyTarget) || "session-default",
    createdAt,
    updatedAt: createdAt,
    lastRunAt: null,
  };

  const paths = resolveJobPaths({ config: ctx?.config, agentId, jobId });
  await writeJsonFile(paths.jobFilePath, job);
  logger.info("WeCom scheduler: created job", {
    agentId,
    jobId,
    kind: job.kind,
    schedule: job.schedule,
    runAt: job.runAt,
    entry: job.entry,
  });
  return job;
}

export async function listJobs({ config, agentId }) {
  const normalizedAgentId = ensureAgentId(agentId);
  const { jobsDir } = resolveJobPaths({ config, agentId: normalizedAgentId, jobId: "placeholder" });

  let entries = [];
  try {
    entries = await readdir(jobsDir, { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const jobs = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    jobs.push(await readJsonFile(path.join(jobsDir, entry.name)));
  }
  jobs.sort((left, right) => String(left.jobId).localeCompare(String(right.jobId)));
  return jobs;
}

export async function getJob({ config, agentId, jobId }) {
  const normalizedAgentId = ensureAgentId(agentId);
  const normalizedJobId = validateJobId(jobId);
  const { jobFilePath } = resolveJobPaths({ config, agentId: normalizedAgentId, jobId: normalizedJobId });
  return await readJsonFile(jobFilePath);
}

export async function saveJob(job, { config }) {
  const normalizedAgentId = ensureAgentId(job?.agentId);
  const normalizedJobId = validateJobId(job?.jobId);
  const { jobFilePath } = resolveJobPaths({ config, agentId: normalizedAgentId, jobId: normalizedJobId });
  await writeJsonFile(jobFilePath, job);
  return job;
}

/**
 * 修改当前 Agent 下任务的启用状态。
 * 依赖 agentId/jobId 定位隔离目录；Tool 仅传入上下文中的 Agent ID。
 */
export async function setJobEnabled({ config, agentId, jobId, enabled }) {
  const job = await getJob({ config, agentId, jobId });
  const updatedJob = {
    ...job,
    enabled: Boolean(enabled),
    updatedAt: new Date().toISOString(),
  };
  await saveJob(updatedJob, { config });
  return updatedJob;
}

export async function deleteJob({ config, agentId, jobId }) {
  const normalizedAgentId = ensureAgentId(agentId);
  const normalizedJobId = validateJobId(jobId);
  const { jobFilePath } = resolveJobPaths({ config, agentId: normalizedAgentId, jobId: normalizedJobId });
  await rm(jobFilePath, { force: true });
}

export function resolveJobRuntimePaths({ config, agentId }) {
  const normalizedAgentId = ensureAgentId(agentId);
  return {
    workspaceDir: resolveAgentWorkspaceDirLocal(normalizedAgentId, config),
    exportsDir: resolveAgentExportsDirLocal(normalizedAgentId, config),
    importsDir: resolveAgentImportsDirLocal(normalizedAgentId, config),
    schedulerRoot: resolveSchedulerRoot(config),
  };
}

export const schedulerStoreTesting = {
  resolveHostPathFromContainerPath,
  parseCronExpression,
  computeNextRun,
  resolveSchedulerRoot,
};
