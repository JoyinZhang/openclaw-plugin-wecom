import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createJob, deleteJob, getJob, listJobs, resolveJobRuntimePaths, setJobEnabled } from "./scheduler-store.js";

// 创建任务后的确认覆盖最多保留一分钟，避免异常中断导致会话状态长期占用。
const SCHEDULE_CONFIRMATION_TTL_MS = 60_000;
// 确认记录目录用于跨 Agent 沙箱进程和 Gateway 进程传递一次性状态。
const SCHEDULE_CONFIRMATIONS_DIRNAME = "confirmations";

function textResult(text, details) {
  return {
    content: [{ type: "text", text }],
    ...(details !== undefined ? { details } : {}),
  };
}

function jsonResult(payload) {
  return textResult(JSON.stringify(payload, null, 2), payload);
}

/**
 * 构造任务创建成功后的模型可见结果。
 * 依赖已持久化的任务元数据；正文只保留在 details，避免模型在当前轮提前执行。
 */
function createJobResult(job) {
  // 计划值优先展示一次性执行时间，其次展示循环表达式或下一次执行时间。
  const scheduleValue =
    normalizeString(job?.runAt)
    || normalizeString(job?.schedule)
    || normalizeString(job?.nextRunAt);
  // 模型可见指令只允许确认计划，不包含消息正文或脚本内容。
  const instruction = [
    `Scheduled job "${normalizeString(job?.jobId)}" was created${scheduleValue ? ` for ${scheduleValue}` : ""}.`,
    "Do not send, repeat, paraphrase, or perform the scheduled content in this turn.",
    "Reply only with a brief confirmation of the schedule; the scheduler will deliver the content when due.",
  ].join("\n");
  return textResult(instruction, { ok: true, action: "create", job });
}

function normalizeString(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 生成隔离的确认状态键。
 * 动态企微 Agent 与唯一私聊或群聊绑定，使用 Agent 键对齐 Gateway 与沙箱进程；共享 Agent 仍使用完整会话键。
 */
function resolveScheduleConfirmationKey({ sessionKey, agentId }) {
  // 规范化 Agent 标识用于识别一对一绑定企微会话的动态 Agent。
  const normalizedAgentId = normalizeString(agentId);
  if (/^wecom-(?:dm|group)-/.test(normalizedAgentId)) {
    return `agent:${normalizedAgentId}`;
  }
  // 规范化会话键用于隔离共享 Agent 下的不同用户和会话。
  const normalizedSessionKey = normalizeString(sessionKey);
  if (normalizedSessionKey) {
    return `session:${normalizedSessionKey}`;
  }
  // Agent 键仅用于旧版工具上下文未提供 sessionKey 的兼容路径。
  return normalizedAgentId ? `agent:${normalizedAgentId}` : "";
}

/**
 * 解析当前会话确认记录的共享文件路径。
 * 依赖 schedulerRoot 和会话键哈希，确保文件名不暴露用户标识且不可路径穿越。
 */
function resolveScheduleConfirmationPaths({ config, sessionKey, agentId }) {
  // 会话状态键用于隔离不同 Agent 和不同企微会话。
  const key = resolveScheduleConfirmationKey({ sessionKey, agentId });
  if (!key) {
    return null;
  }
  // 调度根目录由现有任务存储配置统一解析，保证两个进程访问同一位置。
  const { schedulerRoot } = resolveJobRuntimePaths({ config, agentId });
  // 确认目录集中存放短期状态，文件名不直接使用外部输入。
  const confirmationDirectory = path.join(schedulerRoot, SCHEDULE_CONFIRMATIONS_DIRNAME);
  // 会话键摘要用于生成固定且不可路径穿越的文件名。
  const confirmationId = createHash("sha256").update(key).digest("hex");
  // 确认文件路径用于一次性写入和原子消费。
  const confirmationPath = path.join(confirmationDirectory, `${confirmationId}.json`);
  return { confirmationDirectory, confirmationPath };
}

/**
 * 将一次性执行时间转换为用户所在时区的固定格式。
 * 依赖任务 runAt 和 timezone；无效时间退回原始值供确认文本展示。
 */
function formatScheduleRunAt(runAt, timezone) {
  // 执行时间对象用于校验并转换 ISO 时间。
  const runAtDate = new Date(runAt);
  if (!Number.isFinite(runAtDate.getTime())) {
    return runAt;
  }
  // 格式化分段用于避免不同系统 locale 产生不同日期顺序。
  const formattedParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: normalizeString(timezone) || "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(runAtDate);
  // 日期字段映射用于构造稳定的 YYYY-MM-DD HH:mm 文本。
  const dateParts = Object.fromEntries(
    formattedParts
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  return `${dateParts.year}-${dateParts.month}-${dateParts.day} ${dateParts.hour}:${dateParts.minute}`;
}

/**
 * 构造不包含任务正文的确定性企微确认文本。
 * 一次性任务展示本地执行时间，周期任务展示 cron 计划。
 */
function buildScheduleConfirmation(job) {
  // 一次性执行时间用于生成用户可读的本地时间。
  const runAt = normalizeString(job?.runAt);
  if (runAt) {
    return `已设置，将在 ${formatScheduleRunAt(runAt, job?.timezone)} 执行。`;
  }
  // cron 表达式是周期任务唯一允许出现在创建轮的计划信息。
  const schedule = normalizeString(job?.schedule);
  return schedule ? `已设置，将按 ${schedule} 执行。` : "已设置，定时任务将按计划执行。";
}

/**
 * 登记当前会话创建任务后的确定性确认文本。
 * 依赖共享调度目录和已持久化 Job；记录不包含任务正文并在一分钟后失效。
 */
async function recordPendingScheduleConfirmation({ config, sessionKey, agentId, job }) {
  // 共享文件路径用于把 Agent 工具执行结果传递给 Gateway。
  const paths = resolveScheduleConfirmationPaths({ config, sessionKey, agentId });
  if (!paths) {
    return;
  }
  // 确认记录只保存固定时间文本和过期时间，不保存任务正文或脚本。
  const entry = {
    text: buildScheduleConfirmation(job),
    expiresAt: Date.now() + SCHEDULE_CONFIRMATION_TTL_MS,
  };
  // 临时文件名保证并发写入不会互相覆盖未完成内容。
  const temporaryPath = `${paths.confirmationPath}.${randomUUID()}.tmp`;
  await mkdir(paths.confirmationDirectory, { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporaryPath, `${JSON.stringify(entry)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporaryPath, paths.confirmationPath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

/**
 * 消费当前会话待发送的确定性确认文本。
 * 依赖共享调度目录中的短期记录；原子认领后每次创建仅消费一次。
 */
export async function consumePendingScheduleConfirmation({ config, sessionKey, agentId }) {
  // 共享文件路径用于定位当前企微会话的待发送确认。
  const paths = resolveScheduleConfirmationPaths({ config, sessionKey, agentId });
  if (!paths) {
    return "";
  }
  // 认领文件名通过唯一后缀确保并发消费者中只有一个能够成功重命名。
  const claimedPath = `${paths.confirmationPath}.${randomUUID()}.claimed`;
  try {
    await rename(paths.confirmationPath, claimedPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return "";
    }
    throw error;
  }
  try {
    // 文件内容只包含固定确认文本和失效时间。
    const serializedEntry = await readFile(claimedPath, "utf8");
    // 确认记录对象用于校验失效时间后返回固定文本。
    const entry = JSON.parse(serializedEntry);
    // 失效时间用于防止异常中断留下的旧记录覆盖后续普通回复。
    const expiresAt = Number(entry?.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) {
      return "";
    }
    return normalizeString(entry?.text) || "已设置，定时任务将按计划执行。";
  } catch {
    return "已设置，定时任务将按计划执行。";
  } finally {
    await rm(claimedPath, { force: true });
  }
}

/**
 * 生成企微 Agent 的定时任务工具指引。
 * 依赖 schedule_job 的普通用户 action，用于提示词 Hook 约束模型不绕过管理员边界。
 */
export function buildScheduleJobGuidance() {
  return [
    "[WeCom scheduled task rule]",
    "For reminders and scheduled work, MUST use the schedule_job tool.",
    "For action=create, provide exactly one of schedule (a 5-field cron expression) or runAt (an ISO date-time), and exactly one of message or script.",
    "After action=create succeeds, the response in that same turn MUST be a brief confirmation containing only the scheduled time.",
    "The confirmation MUST NOT include any scheduled message or script content, even if that content appeared in the user's request; do not quote, repeat, paraphrase, summarize, or perform it before the scheduler runs.",
    "Use only action=create/list/disable/enable/delete for jobs owned by the current Agent.",
    "Do NOT invoke host cron, install_cron, run_due, the exec tool, shell scheduling commands, or heredoc to create or run schedules.",
    "Do NOT assume /workspace is a host path or provide any host path; schedule_job stores scripts in the current Agent's isolated exports directory.",
  ].join("\n");
}

export function createScheduleJobTool() {
  return (ctx = {}) => {
    return {
      name: "schedule_job",
      label: "Schedule Sandbox Job",
      description: [
        "Create and manage host-side scheduled jobs for the current agent.",
        "Jobs are persisted on the host and executed in a one-off sandbox, not by giving cron access to the running agent container.",
      ].join("\n"),
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["create", "list", "disable", "enable", "delete"],
            description: "Scheduler action to perform.",
          },
          jobId: {
            type: "string",
            description: "Required for create. Lowercase letters, digits, underscore, hyphen.",
          },
          schedule: {
            type: "string",
            description: "5-field cron expression for create. Minimum supported interval is 5 minutes.",
          },
          runAt: {
            type: "string",
            description: "ISO date-time for a one-time job. Use either runAt or schedule.",
          },
          message: {
            type: "string",
            description: "Text sent to the current WeCom session when the job runs.",
          },
          script: {
            type: "string",
            description: "Shell script stored in the current agent exports and run in a one-off sandbox.",
          },
          timeoutSec: {
            type: "integer",
            description: "Optional sandbox timeout in seconds. Default 600, max 1800.",
          },
          notifyOn: {
            type: "array",
            items: { type: "string" },
            description: "Optional notification phases, e.g. success/failure.",
          },
        },
        required: ["action"],
        additionalProperties: false,
      },
      async execute(_toolCallId, input = {}) {
        try {
          const action = normalizeString(input.action).toLowerCase();
          if (action === "create") {
            const job = await createJob(input, {
              agentId: ctx.agentId,
              accountId: ctx.agentAccountId,
              config: ctx.config,
            });
            await recordPendingScheduleConfirmation({
              config: ctx.config,
              sessionKey: ctx.sessionKey,
              agentId: ctx.agentId,
              job,
            });
            return createJobResult(job);
          }
          if (action === "list") {
            const jobs = await listJobs({
              agentId: ctx.agentId,
              config: ctx.config,
            });
            return jsonResult({ ok: true, action, jobs });
          }
          if (action === "disable" || action === "enable") {
            const job = await setJobEnabled({
              agentId: ctx.agentId,
              config: ctx.config,
              jobId: input.jobId,
              enabled: action === "enable",
            });
            return jsonResult({ ok: true, action, job });
          }
          if (action === "delete") {
            const job = await getJob({
              agentId: ctx.agentId,
              config: ctx.config,
              jobId: input.jobId,
            });
            await deleteJob({
              agentId: ctx.agentId,
              config: ctx.config,
              jobId: input.jobId,
            });
            return jsonResult({ ok: true, action, job });
          }
          throw new Error(`unsupported action: ${input.action}`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return jsonResult({ ok: false, error: message, action: input?.action ?? "" });
        }
      },
    };
  };
}
