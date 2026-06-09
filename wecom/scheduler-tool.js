import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJob, listJobs } from "./scheduler-store.js";
import { installManagedSchedulerCron } from "./scheduler-cron.js";
import { runSchedulerTick } from "./scheduler-tick.js";
import { runSchedulerSandboxJob } from "./sandbox-job-runner.js";
import { wecomChannelPlugin } from "./channel-plugin.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_DIR = path.resolve(MODULE_DIR, "..");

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

function normalizeAgentList(config, agentId) {
  const normalized = normalizeString(agentId).toLowerCase();
  if (!normalized) {
    return config;
  }

  const agentList = Array.isArray(config?.agents?.list) ? config.agents.list : [];
  const agent = agentList.find((entry) => normalizeString(entry?.id).toLowerCase() === normalized);
  if (!agent) {
    throw new Error(`unknown agent: ${agentId}`);
  }

  return {
    ...config,
    agents: {
      ...(config?.agents ?? {}),
      list: [agent],
    },
  };
}

function resolveInstallCronInput(input = {}) {
  return {
    schedule: normalizeString(input.tickSchedule) || normalizeString(input.schedule),
    repoDir: normalizeString(input.repoDir) || DEFAULT_REPO_DIR,
    nodeBin: normalizeString(input.nodeBin) || process.execPath || "/usr/bin/node",
    configPath: normalizeString(input.configPath),
    logPath: normalizeString(input.logPath),
  };
}

function createDefaultRunDueTick(ctx) {
  return async (input = {}) => {
    const agentId = normalizeString(input.agentId) || normalizeString(ctx.agentId);
    const config = agentId ? normalizeAgentList(ctx.config, agentId) : ctx.config;
    return runSchedulerTick({
      config,
      runJob: ({ job, paths, config: tickConfig }) =>
        runSchedulerSandboxJob({ config: tickConfig, job, paths }),
      sendText: wecomChannelPlugin.outbound.sendText,
      sendMedia: wecomChannelPlugin.outbound.sendMedia,
    });
  };
}

export function createScheduleJobTool(deps = {}) {
  const installCron = deps.installCron ?? (async (input) => installManagedSchedulerCron(input));

  return (ctx = {}) => {
    const runDueTick = deps.runDueTick ?? createDefaultRunDueTick(ctx);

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
            enum: ["create", "list", "install_cron", "run_due"],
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
          tickSchedule: {
            type: "string",
            description: "5-field cron expression used when installing the host cron tick.",
          },
          repoDir: {
            type: "string",
            description: "Override the plugin repository root when installing cron.",
          },
          nodeBin: {
            type: "string",
            description: "Override the Node binary used by the host cron job.",
          },
          configPath: {
            type: "string",
            description: "Override the OpenClaw config path used by the host cron job.",
          },
          logPath: {
            type: "string",
            description: "Override the scheduler log path used by the host cron job.",
          },
          entry: {
            type: "string",
            description: "Workspace script path under /workspace/exports/jobs/.",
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
          agentId: {
            type: "string",
            description: "Optional agent override for run_due.",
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
          if (action === "install_cron") {
            const result = await installCron({
              ...resolveInstallCronInput(input),
            });
            return jsonResult({ ok: true, action, ...result });
          }
          if (action === "run_due") {
            const summary = await runDueTick({
              agentId: normalizeString(input.agentId) || ctx.agentId,
            });
            return jsonResult({ ok: true, action, summary });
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
