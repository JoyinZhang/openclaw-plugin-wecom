import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { mkdir, open, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { logger } from "../logger.js";
import { acquireFileLock, releaseFileLock } from "./scheduler-lock.js";
import {
  getJob,
  listJobs,
  resolveHostPathFromContainerPath,
  resolveJobRuntimePaths,
  saveJob,
  schedulerStoreTesting,
} from "./scheduler-store.js";

// Linux 文件句柄路径用于锚定 outbox 的逐层目录访问。
const PROCESS_FD_ROOT = "/proc/self/fd";
// 目录打开标志拒绝最后一段符号链接。
const DIRECTORY_OPEN_FLAGS = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;
// 消息与 ack 读取标志拒绝最终文件符号链接。
const FILE_READ_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;
// ack 临时文件使用独占创建，避免覆盖 Agent 预置路径。
const ACK_CREATE_FLAGS = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;

function normalizeString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeSet(values) {
  return new Set(
    Array.isArray(values)
      ? values.map((entry) => normalizeString(entry).toLowerCase()).filter(Boolean)
      : [],
  );
}

function isDueJob(job, now) {
  if (job?.enabled === false) {
    return false;
  }
  const nextRunAtMs = Date.parse(String(job?.nextRunAt ?? ""));
  return Number.isFinite(nextRunAtMs) && nextRunAtMs <= now.getTime();
}

function resolveDefaultNotifyTargetFromAgentId(agentId) {
  const normalized = normalizeString(agentId).toLowerCase();
  if (!normalized) {
    return "";
  }

  const dmMatch = normalized.match(/^wecom-(?:(.+?)-)?dm-(.+)$/);
  if (dmMatch?.[2]) {
    return `wecom:user:${dmMatch[2]}`;
  }

  const groupMatch = normalized.match(/^wecom-(?:(.+?)-)?group-(.+)$/);
  if (groupMatch?.[2]) {
    return `wecom:group:${groupMatch[2]}`;
  }

  return "";
}

function resolveEffectiveNotifyTarget(job) {
  return resolveDefaultNotifyTargetFromAgentId(job?.agentId);
}

function buildRunResult(result) {
  const exitCode = Number.isInteger(result?.exitCode)
    ? result.exitCode
    : result?.ok === false
      ? 1
      : 0;
  return {
    exitCode,
    error: normalizeString(result?.error),
  };
}

function computeNextRunAt(job, now) {
  const parsed = schedulerStoreTesting.parseCronExpression(String(job?.schedule ?? ""));
  return schedulerStoreTesting.computeNextRun(parsed, now).toISOString();
}

/**
 * 为单个 Agent 任务获取 Linux 内核锁。
 * 依赖 schedulerRoot 和任务归属；返回 null 表示其他 Tick 或用户操作正在持锁。
 */
export async function acquireJobLock({ config, job }) {
  // 锁目录固定在 schedulerRoot 的 Agent 边界内。
  const schedulerRoot = schedulerStoreTesting.resolveSchedulerRoot(config);
  const lockDirectory = path.join(schedulerRoot, "locks", String(job?.agentId ?? ""));
  const lockPath = path.join(lockDirectory, `${String(job?.jobId ?? "")}.lock`);
  return await acquireFileLock(lockPath);
}

/**
 * 释放当前 Tick 持有的内核锁。
 * 依赖 acquireJobLock 返回的持有者；不会删除共享锁路径。
 */
async function releaseJobLock(lock) {
  await releaseFileLock(lock);
}

async function collectAgentIds(config) {
  const configured = Array.isArray(config?.agents?.list)
    ? config.agents.list.map((entry) => normalizeString(entry?.id).toLowerCase()).filter(Boolean)
    : [];
  const discovered = [];
  const schedulerRoot = schedulerStoreTesting.resolveSchedulerRoot(config);
  const jobsRoot = path.join(schedulerRoot, "jobs");

  try {
    const entries = await readdir(jobsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        discovered.push(normalizeString(entry.name).toLowerCase());
      }
    }
  } catch (error) {
    if (!error || typeof error !== "object" || error.code !== "ENOENT") {
      throw error;
    }
  }

  return [...new Set([...configured, ...discovered])];
}

/** 返回已打开目录的 Linux 句柄路径，避免重新解析 Agent 可控的上级目录。 */
function resolveFileHandlePath(handle, childName = "") {
  return path.join(PROCESS_FD_ROOT, String(handle.fd), childName);
}

/**
 * 打开真实目录并拒绝符号链接。
 * 依赖 Linux O_NOFOLLOW；allowMissing 只用于不存在即无消息的 outbox 路径。
 */
async function openRealDirectory(directoryPath, label, { allowMissing = false } = {}) {
  try {
    return await open(directoryPath, DIRECTORY_OPEN_FLAGS);
  } catch (error) {
    if (allowMissing && error && typeof error === "object" && error.code === "ENOENT") {
      return null;
    }
    if (error && typeof error === "object" && ["ELOOP", "ENOTDIR"].includes(error.code)) {
      throw new Error(`${label} must be a real directory and not a symbolic link`, { cause: error });
    }
    throw error;
  }
}

/**
 * 在已打开父目录内打开或创建真实子目录。
 * 依赖固定子目录名；返回句柄由调用方关闭。
 */
async function openChildDirectory(
  parentHandle,
  childName,
  label,
  { create = false, allowMissing = false } = {},
) {
  const directoryPath = resolveFileHandlePath(parentHandle, childName);
  if (create) {
    try {
      await mkdir(directoryPath, { mode: 0o700 });
    } catch (error) {
      if (!error || typeof error !== "object" || error.code !== "EEXIST") {
        throw error;
      }
    }
  }
  return await openRealDirectory(directoryPath, label, { allowMissing });
}

/** 逆序关闭一组目录句柄，依赖调用方按父到子顺序传入。 */
async function closeDirectoryHandles(handles) {
  for (const handle of [...handles].reverse()) {
    if (handle) {
      await handle.close();
    }
  }
}

/**
 * 逐层打开 exports/outbox/<job>/acks 真实目录。
 * 依赖已解析的 Agent exports 路径；outbox 或 job 不存在时返回 null。
 */
async function openOutboxDirectoryHandles(exportsDir, jobId) {
  const handles = [];
  try {
    const exportsHandle = await openRealDirectory(exportsDir, "agent exports directory");
    handles.push(exportsHandle);
    const outboxHandle = await openChildDirectory(
      exportsHandle,
      "outbox",
      "outbox directory",
      { allowMissing: true },
    );
    if (!outboxHandle) {
      await closeDirectoryHandles(handles);
      return null;
    }
    handles.push(outboxHandle);
    const jobHandle = await openChildDirectory(
      outboxHandle,
      jobId,
      "job outbox directory",
      { allowMissing: true },
    );
    if (!jobHandle) {
      await closeDirectoryHandles(handles);
      return null;
    }
    handles.push(jobHandle);
    // ack 目录在发送前验证或创建，链接异常时不得先触发企微发送。
    const ackHandle = await openChildDirectory(jobHandle, "acks", "outbox ack directory", {
      create: true,
    });
    handles.push(ackHandle);
    return { handles, jobHandle, ackHandle };
  } catch (error) {
    await closeDirectoryHandles(handles);
    throw error;
  }
}

/**
 * 通过已验证 ack 目录句柄原子写入结果。
 * 依赖固定消息文件名；原子 rename 只替换目录项而不会跟随目标链接。
 */
async function writeAckFile(ackHandle, fileName, payload) {
  const ackPath = resolveFileHandlePath(ackHandle, fileName);
  const tempPath = resolveFileHandlePath(
    ackHandle,
    `.${fileName}.${process.pid}.${randomUUID()}.tmp`,
  );
  let tempHandle;
  try {
    tempHandle = await open(tempPath, ACK_CREATE_FLAGS, 0o600);
    await tempHandle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await tempHandle.sync();
    await tempHandle.close();
    tempHandle = undefined;
    await rename(tempPath, ackPath);
    await ackHandle.sync();
  } finally {
    if (tempHandle) {
      await tempHandle.close();
    }
    await rm(tempPath, { force: true });
  }
}

/**
 * 生成 outbox 源文件签名。
 * 依赖文件元数据与内容摘要；同名文件被重写后会得到不同签名并允许再次发送。
 */
function buildOutboxSourceSignature(sourceStat, raw) {
  const digest = createHash("sha256").update(raw).digest("hex");
  return [
    sourceStat.dev,
    sourceStat.ino,
    sourceStat.size,
    sourceStat.mtimeMs,
    sourceStat.ctimeMs,
    digest,
  ].join(":");
}

/**
 * 判断当前源文件是否已有不可自动重试的 ack。
 * 依赖 durable claim 与 sourceSignature；源文件变化后才允许再次发送。
 */
async function hasTerminalAck(ackHandle, fileName, sourceSignature) {
  let ackFileHandle;
  try {
    const ackPath = resolveFileHandlePath(ackHandle, fileName);
    ackFileHandle = await open(ackPath, FILE_READ_FLAGS);
    const ack = JSON.parse(await ackFileHandle.readFile("utf8"));
    const deliveryState = normalizeString(ack?.deliveryState).toLowerCase();
    return ack?.sourceSignature === sourceSignature && (
      ack?.ok === true ||
      ["claimed", "delivered", "uncertain"].includes(deliveryState)
    );
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return false;
    }
    if (error && typeof error === "object" && error.code === "ELOOP") {
      throw new Error(`outbox ack must not be a symbolic link: ${fileName}`, { cause: error });
    }
    throw error;
  } finally {
    if (ackFileHandle) {
      await ackFileHandle.close();
    }
  }
}

async function flushJobOutbox({ job, paths, config, sendText, sendMedia }) {
  const directoryHandles = await openOutboxDirectoryHandles(paths.exportsDir, job.jobId);
  if (!directoryHandles) {
    return { delivered: 0 };
  }

  try {
    const entries = await readdir(resolveFileHandlePath(directoryHandles.jobHandle), {
      withFileTypes: true,
    });
    const target = resolveEffectiveNotifyTarget(job);
    const messageFiles = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right));

    let delivered = 0;
    for (const fileName of messageFiles) {
      let sourceSignature = "";
      // 标记本次源文件是否已在发送前持久化 claim。
      let deliveryClaimed = false;
      let messageHandle;
      try {
        const messagePath = resolveFileHandlePath(directoryHandles.jobHandle, fileName);
        messageHandle = await open(messagePath, FILE_READ_FLAGS);
        const raw = await messageHandle.readFile("utf8");
        const sourceStat = await messageHandle.stat();
        await messageHandle.close();
        messageHandle = undefined;
        sourceSignature = buildOutboxSourceSignature(sourceStat, raw);
        if (
          await hasTerminalAck(directoryHandles.ackHandle, fileName, sourceSignature)
        ) {
          continue;
        }

        const payload = JSON.parse(raw);
        const type = normalizeString(payload?.type).toLowerCase();
        const accountId = normalizeString(job?.accountId) || "default";
        const to = target;
        if (!to) {
          throw new Error(`job ${job.jobId} has no resolvable notify target`);
        }

        // mediaUrl 仅在严格校验 /workspace/ 引用后解析为宿主路径。
        let mediaUrl = "";
        if (type === "media") {
          const mediaRef = normalizeString(payload?.mediaUrl);
          if (!mediaRef.startsWith("/workspace/")) {
            throw new Error(`outbox mediaUrl must start with /workspace/: ${fileName}`);
          }
          mediaUrl = resolveHostPathFromContainerPath({
            containerPath: mediaRef,
            workspaceDir: paths.workspaceDir,
            exportsDir: paths.exportsDir,
            importsDir: paths.importsDir,
          });
        } else if (type !== "text") {
          throw new Error(`unsupported outbox message type: ${type || "unknown"}`);
        }

        await writeAckFile(directoryHandles.ackHandle, fileName, {
          ok: null,
          deliveryState: "claimed",
          claimedAt: new Date().toISOString(),
          sourceSignature,
          fileName,
        });
        deliveryClaimed = true;

        if (type === "text") {
          await sendText({
            cfg: config,
            to,
            text: String(payload?.text ?? ""),
            accountId,
          });
        } else {
          await sendMedia({
            cfg: config,
            to,
            text: String(payload?.text ?? ""),
            mediaUrl,
            mediaLocalRoots: [paths.workspaceDir, paths.exportsDir, paths.importsDir],
            accountId,
          });
        }

        await writeAckFile(directoryHandles.ackHandle, fileName, {
          ok: true,
          deliveryState: "delivered",
          deliveredAt: new Date().toISOString(),
          sourceSignature,
          fileName,
        });
        delivered += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("WeCom scheduler: failed to deliver outbox message", {
          agentId: job.agentId,
          jobId: job.jobId,
          fileName,
          error: message,
        });
        await writeAckFile(directoryHandles.ackHandle, fileName, {
          ok: false,
          deliveryState: deliveryClaimed ? "uncertain" : "rejected",
          deliveredAt: new Date().toISOString(),
          sourceSignature: sourceSignature || null,
          fileName,
          error: message,
        });
      } finally {
        if (messageHandle) {
          await messageHandle.close();
        }
      }
    }
    return { delivered };
  } finally {
    await closeDirectoryHandles(directoryHandles.handles);
  }
}

async function maybeSendRunNotification({ job, config, runResult, sendText }) {
  const phases = normalizeSet(job?.notifyOn);
  const success = runResult.exitCode === 0;
  if ((success && !phases.has("success")) || (!success && !phases.has("failure"))) {
    return false;
  }

  const to = resolveEffectiveNotifyTarget(job);
  if (!to) {
    return false;
  }

  const lines = success
    ? [`任务 ${job.jobId} 执行成功`, `agent: ${job.agentId}`, `exitCode: ${runResult.exitCode}`]
    : [
        `任务 ${job.jobId} 执行失败`,
        `agent: ${job.agentId}`,
        `exitCode: ${runResult.exitCode}`,
        ...(runResult.error ? [runResult.error] : []),
      ];

  await sendText({
    cfg: config,
    to,
    text: lines.join("\n"),
    accountId: normalizeString(job?.accountId) || "default",
  });
  return true;
}

export async function runSchedulerTick({
  config,
  now = new Date(),
  canRunJob = () => true,
  runJob,
  sendText,
  sendMedia,
} = {}) {
  if (typeof runJob !== "function") {
    throw new Error("runSchedulerTick requires a runJob function");
  }
  if (typeof sendText !== "function") {
    throw new Error("runSchedulerTick requires a sendText function");
  }
  if (typeof sendMedia !== "function") {
    throw new Error("runSchedulerTick requires a sendMedia function");
  }

  const effectiveNow = now instanceof Date ? now : new Date(now);
  const summary = {
    jobsSeen: 0,
    jobsDue: 0,
    jobsRun: 0,
    outboxDelivered: 0,
    notificationsSent: 0,
  };

  const agentIds = await collectAgentIds(config);
  for (const agentId of agentIds) {
    const jobs = await listJobs({ config, agentId });
    for (const job of jobs) {
      summary.jobsSeen += 1;
      if (!isDueJob(job, effectiveNow)) {
        continue;
      }

      summary.jobsDue += 1;
      // 原子锁保证多个 Tick 进程不会同时执行同一任务。
      const lock = await acquireJobLock({ config, job, now: effectiveNow });
      if (!lock) {
        continue;
      }

      try {
        // 抢锁后重新读取，避免等待锁期间被停用或已经推进过执行时间。
        const currentJob = await getJob({
          config,
          agentId: job.agentId,
          jobId: job.jobId,
        });
        if (!isDueJob(currentJob, effectiveNow)) {
          continue;
        }

        // 发送通道未就绪时保留原调度点，避免一次性任务在副作用前被消费。
        if (!(await canRunJob(currentJob))) {
          continue;
        }

        // 所有任务先推进本次调度点并持久化 claim，再触发发送或 sandbox 副作用。
        const updatedAt = effectiveNow.toISOString();
        const oneTime = Boolean(normalizeString(currentJob.runAt));
        const executionJob = {
          ...currentJob,
          enabled: oneTime ? false : currentJob.enabled,
          nextRunAt: oneTime ? null : computeNextRunAt(currentJob, effectiveNow),
          updatedAt,
          lastAttemptAt: updatedAt,
        };
        await saveJob(executionJob, { config });

        const paths = resolveJobRuntimePaths({ config, agentId: executionJob.agentId });
        // 默认没有 outbox 发送，只有脚本任务会刷新该目录。
        let outboxResult = { delivered: 0 };
        // 执行结果统一用于状态落盘和可选通知。
        let runResult;
        try {
          if (executionJob.kind === "message") {
            const to = resolveEffectiveNotifyTarget(executionJob);
            if (!to) {
              throw new Error(`job ${executionJob.jobId} has no resolvable notify target`);
            }
            await sendText({
              cfg: config,
              to,
              text: String(executionJob.message ?? ""),
              accountId: normalizeString(executionJob.accountId) || "default",
            });
            runResult = { exitCode: 0, error: "" };
          } else {
            runResult = buildRunResult(
              await runJob({
                job: executionJob,
                paths,
                config,
                now: effectiveNow,
              }),
            );
            outboxResult = await flushJobOutbox({
              job: executionJob,
              paths,
              config,
              sendText,
              sendMedia,
            });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          runResult = { exitCode: 1, error: message };
          logger.warn("WeCom scheduler: job execution failed", {
            agentId: executionJob.agentId,
            jobId: executionJob.jobId,
            error: message,
          });
        }

        await saveJob(
          {
            ...executionJob,
            enabled: executionJob.enabled,
            updatedAt,
            lastRunAt: updatedAt,
            nextRunAt: executionJob.nextRunAt,
            lastExitCode: runResult.exitCode,
            lastError: runResult.error || null,
          },
          { config },
        );

        summary.jobsRun += 1;
        summary.outboxDelivered += outboxResult.delivered;

        try {
          const notificationSent = await maybeSendRunNotification({
            job: executionJob,
            config,
            runResult,
            sendText,
          });
          if (notificationSent) {
            summary.notificationsSent += 1;
          }
        } catch (error) {
          logger.warn("WeCom scheduler: failed to send run notification", {
            agentId: executionJob.agentId,
            jobId: executionJob.jobId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        await releaseJobLock(lock);
      }
    }
  }

  return summary;
}

export const schedulerTickTesting = {
  resolveDefaultNotifyTargetFromAgentId,
  resolveEffectiveNotifyTarget,
};
