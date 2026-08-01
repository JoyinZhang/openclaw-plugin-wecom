import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { logger } from "../logger.js";
import { acquireFileLock, releaseFileLock } from "./scheduler-lock.js";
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
// Linux 目录句柄路径用于把后续操作锚定到已经校验的真实目录，避免路径替换竞态。
const PROCESS_FD_ROOT = "/proc/self/fd";
// 限制单个任务脚本大小，避免模型将大文件写入 Agent exports。
const MAX_SCRIPT_BYTES = 64 * 1024;
// 打开目录时禁止跟随最后一段符号链接。
const DIRECTORY_OPEN_FLAGS = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;
// 创建临时脚本时要求文件不存在且禁止跟随符号链接。
const SCRIPT_CREATE_FLAGS = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
// 创建任务 JSON 临时文件时要求文件不存在且禁止跟随符号链接。
const JSON_CREATE_FLAGS = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
// Agent 制品锁忙时的轮询间隔，避免并发任务直接失败。
const ARTIFACT_LOCK_RETRY_MS = 25;
// Agent 制品锁的最长等待时间，防止异常持锁永久阻塞用户请求。
const ARTIFACT_LOCK_TIMEOUT_MS = 5000;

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

/** 返回 Agent/job 唯一对应的共享内核锁路径。 */
function resolveJobLockPath({ config, agentId, jobId }) {
  return path.join(resolveSchedulerRoot(config), "locks", agentId, `${jobId}.lock`);
}

/**
 * 在任务共享锁内执行一次 store 写操作。
 * 依赖 Linux flock；锁被 Tick 或其他用户操作持有时返回明确 busy 错误。
 */
async function withJobMutationLock({ config, agentId, jobId }, operation) {
  const lockPath = resolveJobLockPath({ config, agentId, jobId });
  const lock = await acquireFileLock(lockPath);
  if (!lock) {
    throw new Error(`job ${jobId} is busy`);
  }
  try {
    return await operation();
  } finally {
    await releaseFileLock(lock);
  }
}

/** 返回单个 Agent 共享 exports 制品锁路径。 */
function resolveAgentArtifactLockPath({ config, agentId }) {
  return path.join(resolveSchedulerRoot(config), "artifact-locks", `${agentId}.lock`);
}

/**
 * 等待获取单个 Agent 的跨进程制品锁。
 * 依赖 Linux flock；不同 job 的共享 exports 元数据切换必须串行执行。
 */
async function acquireAgentArtifactLock({ config, agentId }) {
  // 锁路径只包含已经标准化的 Agent ID。
  const lockPath = resolveAgentArtifactLockPath({ config, agentId });
  // 固定截止时间限制所有非阻塞 flock 重试的总时长。
  const deadline = Date.now() + ARTIFACT_LOCK_TIMEOUT_MS;
  while (true) {
    // 当前尝试返回真实持有者或锁忙标记。
    const lock = await acquireFileLock(lockPath);
    if (lock) {
      return lock;
    }
    if (Date.now() >= deadline) {
      throw new Error(`agent ${agentId} artifacts are busy`);
    }
    await delay(ARTIFACT_LOCK_RETRY_MS);
  }
}

/** 在 Agent 制品锁内执行一次共享 exports 目录变更。 */
async function withAgentArtifactLock({ config, agentId }, operation) {
  // 已获取的持有者必须在操作结束后释放。
  const lock = await acquireAgentArtifactLock({ config, agentId });
  try {
    return await operation();
  } finally {
    await releaseFileLock(lock);
  }
}

/**
 * 将任务 JSON 持久化为完整的原子版本。
 * 依赖同目录临时文件、文件/目录 fsync 与 rename；无锁读者不会看到截断内容。
 */
async function writeJsonFile(filePath, payload) {
  // 任务目录固定在 schedulerRoot/Agent 下。
  const directoryPath = path.dirname(filePath);
  await mkdir(directoryPath, { recursive: true });
  // 目录句柄锚定目标和临时文件，避免父目录在写入期间被替换。
  const directoryHandle = await open(directoryPath, DIRECTORY_OPEN_FLAGS);
  // 固定目标文件名来自已校验的 jobId。
  const fileName = path.basename(filePath);
  // 随机临时文件名避免异常进程或并发保存相互覆盖。
  const tempName = `.${fileName}.${process.pid}.${randomUUID()}.tmp`;
  // 临时文件与目标均通过已打开目录句柄解析。
  const tempPath = resolveFileHandlePath(directoryHandle, tempName);
  const targetPath = resolveFileHandlePath(directoryHandle, fileName);
  let tempHandle;
  try {
    tempHandle = await open(tempPath, JSON_CREATE_FLAGS, 0o600);
    await tempHandle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await tempHandle.sync();
    await tempHandle.close();
    tempHandle = undefined;
    await rename(tempPath, targetPath);
    await directoryHandle.sync();
  } finally {
    if (tempHandle) {
      await tempHandle.close();
    }
    await rm(tempPath, { force: true });
    await directoryHandle.close();
  }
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

/** 返回已打开目录的 Linux 句柄路径，供子项操作避免重新解析上级目录。 */
function resolveFileHandlePath(handle, childName = "") {
  return path.join(PROCESS_FD_ROOT, String(handle.fd), childName);
}

/**
 * 打开真实目录并拒绝符号链接。
 * 依赖 Linux O_NOFOLLOW；调用方使用返回句柄锚定后续子路径操作并负责关闭。
 */
async function openRealDirectory(directoryPath, label) {
  try {
    return await open(directoryPath, DIRECTORY_OPEN_FLAGS);
  } catch (error) {
    if (error && typeof error === "object" && ["ELOOP", "ENOTDIR"].includes(error.code)) {
      throw new Error(`${label} must not be a symbolic link`, { cause: error });
    }
    throw error;
  }
}

/**
 * 在已打开父目录中创建或打开真实子目录。
 * 依赖父目录句柄和固定子目录名；返回的句柄由调用方关闭。
 */
async function openOrCreateChildDirectory(parentHandle, childName, label) {
  const directoryPath = resolveFileHandlePath(parentHandle, childName);
  try {
    await mkdir(directoryPath, { mode: 0o700 });
  } catch (error) {
    if (!error || typeof error !== "object" || error.code !== "EEXIST") {
      throw error;
    }
  }
  return await openRealDirectory(directoryPath, label);
}

/**
 * 在已打开父目录中打开现有真实子目录。
 * 依赖父目录句柄；目录不存在时返回 null，符号链接仍明确拒绝。
 */
async function openExistingChildDirectory(parentHandle, childName, label) {
  const directoryPath = resolveFileHandlePath(parentHandle, childName);
  try {
    return await openRealDirectory(directoryPath, label);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/**
 * 临时把目录收紧为当前 Gateway 进程独占，并返回原始元数据。
 * 依赖 Gateway 与 sandbox 使用不同 UID；写入完成后必须调用 restoreDirectoryMetadata。
 */
async function secureDirectoryForGateway(handle) {
  const original = await handle.stat();
  const gatewayUid = typeof process.getuid === "function" ? process.getuid() : original.uid;
  const gatewayGid = typeof process.getgid === "function" ? process.getgid() : original.gid;
  try {
    await handle.chmod(0o000);
    await handle.chown(gatewayUid, gatewayGid);
    await handle.chmod(0o700);
  } catch (error) {
    try {
      await restoreDirectoryMetadata(handle, original);
    } catch (restoreError) {
      throw new AggregateError(
        [error, restoreError],
        "failed to secure directory for Gateway and restore its metadata",
      );
    }
    throw error;
  }
  return original;
}

/**
 * 恢复目录原有属主和权限。
 * 依赖 secureDirectoryForGateway 返回的元数据；用于结束 Gateway 临时独占。
 */
async function restoreDirectoryMetadata(handle, original) {
  await handle.chmod(0o700);
  await handle.chown(original.uid, original.gid);
  await handle.chmod(original.mode & 0o777);
}

/** 确认目标脚本不是符号链接；目录已独占，因此检查后不会被 Agent 替换。 */
async function rejectSymlinkedScript(scriptPath) {
  try {
    const scriptStat = await lstat(scriptPath);
    if (scriptStat.isSymbolicLink()) {
      throw new Error("run.sh must not be a symbolic link");
    }
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

/**
 * 将脚本原子写入已独占的任务目录。
 * 依赖真实任务目录句柄和 sandbox 属主；临时文件不会暴露半写入内容。
 */
async function writeScriptAtomically({ jobHandle, script, owner }) {
  const scriptPath = resolveFileHandlePath(jobHandle, "run.sh");
  await rejectSymlinkedScript(scriptPath);

  // 随机临时文件名避免多个 Gateway 写入尝试相互覆盖。
  const tempName = `.run.sh.${process.pid}.${randomUUID()}.tmp`;
  const tempPath = resolveFileHandlePath(jobHandle, tempName);
  let tempHandle;
  try {
    tempHandle = await open(tempPath, SCRIPT_CREATE_FLAGS, 0o700);
    await tempHandle.writeFile(script, "utf8");
    await tempHandle.chmod(0o700);
    await tempHandle.chown(owner.uid, owner.gid);
    await tempHandle.close();
    tempHandle = undefined;
    await rename(tempPath, scriptPath);
  } finally {
    if (tempHandle) {
      await tempHandle.close();
    }
    await rm(tempPath, { force: true });
  }
}

/**
 * 将脚本写入当前 Agent 的固定 exports 路径。
 * 依赖 Linux 目录句柄和 Gateway/sandbox UID 隔离；拒绝任一可写子路径的符号链接。
 */
async function writeJobScript({ config, agentId, jobId, script }) {
  const exportsDirectory = resolveAgentExportsDirLocal(agentId, config);
  const owner = resolveSandboxOwner(config);
  await mkdir(exportsDirectory, { recursive: true, mode: 0o700 });

  // 三层目录句柄及其原始元数据用于逐层阻止 Agent 并发替换路径。
  const exportsHandle = await openRealDirectory(exportsDirectory, "agent exports directory");
  let exportsMetadata;
  let jobsHandle;
  let jobsMetadata;
  let jobHandle;
  let jobMetadata;
  let completed = false;
  try {
    exportsMetadata = await secureDirectoryForGateway(exportsHandle);
    jobsHandle = await openOrCreateChildDirectory(exportsHandle, "jobs", "jobs directory");
    jobsMetadata = await secureDirectoryForGateway(jobsHandle);
    jobHandle = await openOrCreateChildDirectory(jobsHandle, jobId, "job directory");
    jobMetadata = await secureDirectoryForGateway(jobHandle);
    await writeScriptAtomically({ jobHandle, script, owner });
    await jobHandle.chown(owner.uid, owner.gid);
    await jobHandle.chmod(0o700);
    // jobs 父目录由 Gateway 管理，仅开放 sandbox 穿越到自身任务目录。
    await jobsHandle.chmod(0o711);
    completed = true;
  } finally {
    if (jobHandle) {
      if (!completed && jobMetadata) {
        await restoreDirectoryMetadata(jobHandle, jobMetadata);
      }
      await jobHandle.close();
    }
    if (jobsHandle) {
      if (!completed && jobsMetadata) {
        await restoreDirectoryMetadata(jobsHandle, jobsMetadata);
      }
      await jobsHandle.close();
    }
    if (exportsMetadata) {
      await restoreDirectoryMetadata(exportsHandle, exportsMetadata);
    }
    await exportsHandle.close();
  }
}

/**
 * 打开并临时独占一个任务制品目录。
 * 依赖已独占的 exports 父目录；目录不存在时仍返回可恢复的根目录描述。
 */
async function prepareJobArtifactDirectory(exportsHandle, rootName, jobId) {
  let rootHandle;
  let rootMetadata;
  let jobHandle;
  let jobMetadata;
  try {
    rootHandle = await openExistingChildDirectory(
      exportsHandle,
      rootName,
      `${rootName} directory`,
    );
    if (!rootHandle) {
      return null;
    }
    rootMetadata = await secureDirectoryForGateway(rootHandle);
    jobHandle = await openExistingChildDirectory(
      rootHandle,
      jobId,
      `${rootName} job directory`,
    );
    if (jobHandle) {
      jobMetadata = await secureDirectoryForGateway(jobHandle);
    }
    return {
      rootHandle,
      rootMetadata,
      jobHandle,
      jobMetadata,
      jobPath: resolveFileHandlePath(rootHandle, jobId),
      removed: false,
    };
  } catch (error) {
    if (jobHandle) {
      if (jobMetadata) {
        await restoreDirectoryMetadata(jobHandle, jobMetadata);
      }
      await jobHandle.close();
    }
    if (rootHandle) {
      if (rootMetadata) {
        await restoreDirectoryMetadata(rootHandle, rootMetadata);
      }
      await rootHandle.close();
    }
    throw error;
  }
}

/**
 * 删除任务对应的 jobs 与 outbox 目录。
 * 依赖 Gateway/sandbox UID 隔离；全部路径验证完成后才删除，拒绝任何符号链接。
 */
async function removeJobArtifacts({ config, agentId, jobId }) {
  const exportsDirectory = resolveAgentExportsDirLocal(agentId, config);
  let exportsHandle;
  try {
    exportsHandle = await openRealDirectory(exportsDirectory, "agent exports directory");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return;
    }
    throw error;
  }

  let exportsMetadata;
  const artifacts = [];
  try {
    exportsMetadata = await secureDirectoryForGateway(exportsHandle);
    for (const rootName of ["jobs", "outbox"]) {
      const artifact = await prepareJobArtifactDirectory(exportsHandle, rootName, jobId);
      if (artifact) {
        artifacts.push(artifact);
      }
    }

    for (const artifact of artifacts) {
      if (artifact.jobHandle) {
        await rm(artifact.jobPath, { recursive: true, force: true });
        artifact.removed = true;
      }
    }
  } finally {
    for (const artifact of [...artifacts].reverse()) {
      if (artifact.jobHandle) {
        if (!artifact.removed && artifact.jobMetadata) {
          await restoreDirectoryMetadata(artifact.jobHandle, artifact.jobMetadata);
        }
        await artifact.jobHandle.close();
      }
      if (artifact.rootMetadata) {
        await restoreDirectoryMetadata(artifact.rootHandle, artifact.rootMetadata);
      }
      await artifact.rootHandle.close();
    }
    if (exportsMetadata) {
      await restoreDirectoryMetadata(exportsHandle, exportsMetadata);
    }
    await exportsHandle.close();
  }
}

/**
 * 在已持有任务锁时完成内容校验、脚本落盘和任务记录保存。
 * 依赖调用方传入已标准化的 Agent/job ID；不得绕过 createJob 直接调用。
 */
async function createJobLocked(input, ctx, agentId, jobId) {
  const now = ctx?.now instanceof Date ? ctx.now : new Date();
  const timing = resolveJobTiming(input, now);
  const content = resolveJobContent(input, jobId);
  const createdAt = now.toISOString();

  if (content.kind === "script") {
    await withAgentArtifactLock(
      { config: ctx?.config, agentId },
      async () => await writeJobScript({
        config: ctx?.config,
        agentId,
        jobId,
        script: content.script,
      }),
    );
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
    // 普通任务的发送目标只能由当前 Agent 会话派生，禁止模型覆盖。
    notifyTarget: "session-default",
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

/**
 * 创建当前 Agent 的调度任务。
 * 依赖上下文 Agent ID 和共享内核锁；运行中的同名任务会返回 busy。
 */
export async function createJob(input, ctx) {
  const agentId = ensureAgentId(ctx?.agentId);
  const jobId = validateJobId(input?.jobId);
  return await withJobMutationLock(
    { config: ctx?.config, agentId, jobId },
    async () => await createJobLocked(input, ctx, agentId, jobId),
  );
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
 * 依赖共享任务锁和 Agent/job 隔离目录；恢复周期任务时从当前时间重新排期。
 */
export async function setJobEnabled({ config, agentId, jobId, enabled, now = new Date() }) {
  const normalizedAgentId = ensureAgentId(agentId);
  const normalizedJobId = validateJobId(jobId);
  const effectiveNow = now instanceof Date ? now : new Date(now);
  const nextEnabled = Boolean(enabled);
  return await withJobMutationLock(
    { config, agentId: normalizedAgentId, jobId: normalizedJobId },
    async () => {
      const job = await getJob({
        config,
        agentId: normalizedAgentId,
        jobId: normalizedJobId,
      });
      if (nextEnabled && job.runAt && (job.lastAttemptAt || job.lastRunAt)) {
        throw new Error(`one-time job ${normalizedJobId} has already been attempted`);
      }

      // 周期任务恢复时跳过停用期间的历史时间点，防止立即补跑过期任务。
      const nextRunAt = nextEnabled && job.schedule
        ? computeNextRun(parseCronExpression(job.schedule), effectiveNow).toISOString()
        : job.nextRunAt;
      const updatedJob = {
        ...job,
        enabled: nextEnabled,
        nextRunAt,
        updatedAt: effectiveNow.toISOString(),
      };
      await saveJob(updatedJob, { config });
      return updatedJob;
    },
  );
}

/**
 * 删除当前 Agent 下的任务记录。
 * 依赖共享任务锁；运行中的任务返回 busy，避免 Tick 保存时复活记录。
 */
export async function deleteJob({ config, agentId, jobId }) {
  const normalizedAgentId = ensureAgentId(agentId);
  const normalizedJobId = validateJobId(jobId);
  await withJobMutationLock(
    { config, agentId: normalizedAgentId, jobId: normalizedJobId },
    async () => await withAgentArtifactLock(
      { config, agentId: normalizedAgentId },
      async () => {
        await removeJobArtifacts({
          config,
          agentId: normalizedAgentId,
          jobId: normalizedJobId,
        });
        const { jobFilePath } = resolveJobPaths({
          config,
          agentId: normalizedAgentId,
          jobId: normalizedJobId,
        });
        await rm(jobFilePath, { force: true });
      },
    ),
  );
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
