import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { logger } from "../logger.js";
import {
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
      const paths = resolveJobRuntimePaths({ config, agentId: job.agentId });
      const runResult = buildRunResult(
        await runJob({
          job,
          paths,
          config,
          now: effectiveNow,
        }),
      );
      const outboxResult = await flushJobOutbox({
        job,
        paths,
        config,
        sendText,
        sendMedia,
      });
      const notificationSent = await maybeSendRunNotification({
        job,
        config,
        runResult,
        sendText,
      });

      const updatedAt = effectiveNow.toISOString();
      await saveJob(
        {
          ...job,
          updatedAt,
          lastRunAt: updatedAt,
          nextRunAt: computeNextRunAt(job, effectiveNow),
          lastExitCode: runResult.exitCode,
          lastError: runResult.error || null,
        },
        { config },
      );

      summary.jobsRun += 1;
      summary.outboxDelivered += outboxResult.delivered;
      if (notificationSent) {
        summary.notificationsSent += 1;
      }
    }
  }

  return summary;
}

export const schedulerTickTesting = {
  resolveDefaultNotifyTargetFromAgentId,
  resolveEffectiveNotifyTarget,
};
