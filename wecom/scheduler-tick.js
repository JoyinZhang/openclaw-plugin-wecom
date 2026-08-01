import { mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { logger } from "../logger.js";
import {
  getJob,
  listJobs,
  resolveHostPathFromContainerPath,
  resolveJobRuntimePaths,
  saveJob,
  schedulerStoreTesting,
} from "./scheduler-store.js";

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
    return `wecom:${dmMatch[2]}`;
  }

  const groupMatch = normalized.match(/^wecom-(?:(.+?)-)?group-(.+)$/);
  if (groupMatch?.[2]) {
    return `wecom:group:${groupMatch[2]}`;
  }

  return "";
}

function resolveEffectiveNotifyTarget(job) {
  const configured = normalizeString(job?.notifyTarget);
  if (configured && configured !== "session-default") {
    return configured;
  }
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
 * 为单个 Agent 任务抢占原子文件锁。
 * 依赖 schedulerRoot、任务超时和当前时间；返回 null 表示其他 Tick 正在执行该任务。
 */
export async function acquireJobLock({ config, job, now = new Date() }) {
  // 锁目录固定在 schedulerRoot 的 Agent 边界内。
  const schedulerRoot = schedulerStoreTesting.resolveSchedulerRoot(config);
  const lockDirectory = path.join(schedulerRoot, "locks", String(job?.agentId ?? ""));
  const lockPath = path.join(lockDirectory, `${String(job?.jobId ?? "")}.lock`);
  const effectiveNow = now instanceof Date ? now : new Date(now);
  // 任务超时之外额外保留五分钟，避免仍在收尾的任务被抢占。
  const staleAfterMs = (Number(job?.timeoutSec) + 300) * 1000;

  await mkdir(lockDirectory, { recursive: true });

  /** 尝试创建独占锁；锁已存在时返回 null。 */
  const tryOpenLock = async () => {
    try {
      return await open(lockPath, "wx");
    } catch (error) {
      if (error && typeof error === "object" && error.code === "EEXIST") {
        return null;
      }
      throw error;
    }
  };

  // 首次原子抢锁结果。
  let handle = await tryOpenLock();
  if (handle) {
    return { handle, lockPath };
  }

  // 已存在锁的文件状态，用于判断是否超过恢复阈值。
  let lockStat;
  try {
    lockStat = await stat(lockPath);
  } catch (error) {
    if (!error || typeof error !== "object" || error.code !== "ENOENT") {
      throw error;
    }
  }

  if (lockStat && effectiveNow.getTime() - lockStat.mtimeMs <= staleAfterMs) {
    return null;
  }

  await rm(lockPath, { force: true });
  handle = await tryOpenLock();
  return handle ? { handle, lockPath } : null;
}

/**
 * 关闭并删除当前 Tick 持有的任务锁。
 * 即使关闭文件句柄失败，也会继续清理锁路径，避免任务永久阻塞。
 */
async function releaseJobLock(lock) {
  try {
    await lock.handle.close();
  } finally {
    await rm(lock.lockPath, { force: true });
  }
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

async function writeAckFile(filePath, payload) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

async function flushJobOutbox({ job, paths, config, sendText, sendMedia }) {
  const outboxDir = path.join(paths.exportsDir, "outbox", job.jobId);
  let entries = [];
  try {
    entries = await readdir(outboxDir, { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return { delivered: 0 };
    }
    throw error;
  }

  const target = resolveEffectiveNotifyTarget(job);
  const messageFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));

  let delivered = 0;
  for (const fileName of messageFiles) {
    const messagePath = path.join(outboxDir, fileName);
    const ackPath = path.join(outboxDir, "acks", fileName);
    try {
      const payload = JSON.parse(await readFile(messagePath, "utf8"));
      const type = normalizeString(payload?.type).toLowerCase();
      const accountId = normalizeString(payload?.accountId) || normalizeString(job?.accountId) || "default";
      const to = normalizeString(payload?.to || payload?.target) || target;
      if (!to) {
        throw new Error(`job ${job.jobId} has no resolvable notify target`);
      }

      if (type === "text") {
        await sendText({
          cfg: config,
          to,
          text: String(payload?.text ?? ""),
          accountId,
        });
      } else if (type === "media") {
        const mediaRef = normalizeString(payload?.mediaUrl);
        if (!mediaRef) {
          throw new Error(`outbox media message is missing mediaUrl: ${fileName}`);
        }
        const mediaUrl = mediaRef.startsWith("/workspace/")
          ? resolveHostPathFromContainerPath({
              containerPath: mediaRef,
              workspaceDir: paths.workspaceDir,
              exportsDir: paths.exportsDir,
              importsDir: paths.importsDir,
            })
          : mediaRef;
        await sendMedia({
          cfg: config,
          to,
          text: String(payload?.text ?? ""),
          mediaUrl,
          mediaLocalRoots: [paths.workspaceDir, paths.exportsDir, paths.importsDir],
          accountId,
        });
      } else {
        throw new Error(`unsupported outbox message type: ${type || "unknown"}`);
      }

      await writeAckFile(ackPath, {
        ok: true,
        deliveredAt: new Date().toISOString(),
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
      await writeAckFile(ackPath, {
        ok: false,
        deliveredAt: new Date().toISOString(),
        fileName,
        error: message,
      });
    }
  }

  return { delivered };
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

        const paths = resolveJobRuntimePaths({ config, agentId: currentJob.agentId });
        // 默认没有 outbox 发送，只有脚本任务会刷新该目录。
        let outboxResult = { delivered: 0 };
        // 执行结果统一用于状态落盘和可选通知。
        let runResult;
        try {
          if (currentJob.kind === "message") {
            const to = resolveEffectiveNotifyTarget(currentJob);
            if (!to) {
              throw new Error(`job ${currentJob.jobId} has no resolvable notify target`);
            }
            await sendText({
              cfg: config,
              to,
              text: String(currentJob.message ?? ""),
              accountId: normalizeString(currentJob.accountId) || "default",
            });
            runResult = { exitCode: 0, error: "" };
          } else {
            runResult = buildRunResult(
              await runJob({
                job: currentJob,
                paths,
                config,
                now: effectiveNow,
              }),
            );
            outboxResult = await flushJobOutbox({
              job: currentJob,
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
            agentId: currentJob.agentId,
            jobId: currentJob.jobId,
            error: message,
          });
        }

        const updatedAt = effectiveNow.toISOString();
        // runAt 存在即为一次性任务，首次尝试后无论结果都停用。
        const oneTime = Boolean(normalizeString(currentJob.runAt));
        await saveJob(
          {
            ...currentJob,
            enabled: oneTime ? false : currentJob.enabled,
            updatedAt,
            lastRunAt: updatedAt,
            nextRunAt: oneTime ? null : computeNextRunAt(currentJob, effectiveNow),
            lastExitCode: runResult.exitCode,
            lastError: runResult.error || null,
          },
          { config },
        );

        summary.jobsRun += 1;
        summary.outboxDelivered += outboxResult.delivered;

        try {
          const notificationSent = await maybeSendRunNotification({
            job: currentJob,
            config,
            runResult,
            sendText,
          });
          if (notificationSent) {
            summary.notificationsSent += 1;
          }
        } catch (error) {
          logger.warn("WeCom scheduler: failed to send run notification", {
            agentId: currentJob.agentId,
            jobId: currentJob.jobId,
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
