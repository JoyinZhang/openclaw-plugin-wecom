import { createJob, deleteJob, getJob, listJobs, setJobEnabled } from "./scheduler-store.js";

function textResult(text, details) {
  return {
    content: [{ type: "text", text }],
    ...(details !== undefined ? { details } : {}),
  };
}

function jsonResult(payload) {
  return textResult(JSON.stringify(payload, null, 2), payload);
}

function normalizeString(value) {
  return typeof value === "string" ? value.trim() : "";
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
          notifyTarget: {
            type: "string",
            description: "Optional notification target. Default session-default.",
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
            return jsonResult({ ok: true, action, job });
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
