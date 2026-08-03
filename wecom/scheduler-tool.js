import { createJob, deleteJob, getJob, listJobs, setJobEnabled } from "./scheduler-store.js";

// 创建任务后的确认覆盖最多保留一分钟，避免异常中断导致会话状态长期占用。
const SCHEDULE_CONFIRMATION_TTL_MS = 60_000;
// 会话级确认映射用于把工具执行结果安全传递到企微最终回复边界。
const pendingScheduleConfirmations = new Map();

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
 * 生成会话级确认状态键。
 * 优先依赖 OpenClaw 会话键保证会话隔离，仅在缺失时退回当前 Agent。
 */
function resolveScheduleConfirmationKey({ sessionKey, agentId }) {
  // 规范化会话键用于隔离同一 Agent 的不同会话。
  const normalizedSessionKey = normalizeString(sessionKey);
  if (normalizedSessionKey) {
    return `session:${normalizedSessionKey}`;
  }
  // Agent 键仅用于旧版工具上下文未提供 sessionKey 的兼容路径。
  const normalizedAgentId = normalizeString(agentId);
  return normalizedAgentId ? `agent:${normalizedAgentId}` : "";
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
 * 依赖工具上下文和已持久化 Job；一分钟后自动清理未消费状态。
 */
function recordPendingScheduleConfirmation({ sessionKey, agentId, job }) {
  // 状态键用于把同一轮工具执行和企微回复关联起来。
  const key = resolveScheduleConfirmationKey({ sessionKey, agentId });
  if (!key) {
    return;
  }
  // 状态对象通过引用身份防止旧定时器删除同键的新确认。
  const entry = { text: buildScheduleConfirmation(job) };
  pendingScheduleConfirmations.set(key, entry);
  // 清理定时器限制异常分发中断时的内存占用。
  const cleanupTimer = setTimeout(() => {
    if (pendingScheduleConfirmations.get(key) === entry) {
      pendingScheduleConfirmations.delete(key);
    }
  }, SCHEDULE_CONFIRMATION_TTL_MS);
  cleanupTimer.unref?.();
}

/**
 * 消费当前会话待发送的确定性确认文本。
 * 依赖与工具上下文一致的 sessionKey 或 Agent 回退键；每次创建仅消费一次。
 */
export function consumePendingScheduleConfirmation({ sessionKey, agentId }) {
  // 状态键用于定位当前企微会话的待发送确认。
  const key = resolveScheduleConfirmationKey({ sessionKey, agentId });
  if (!key) {
    return "";
  }
  // 待发送状态读取后立即删除，避免覆盖后续普通回复。
  const entry = pendingScheduleConfirmations.get(key);
  pendingScheduleConfirmations.delete(key);
  return entry?.text ?? "";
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
            recordPendingScheduleConfirmation({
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
