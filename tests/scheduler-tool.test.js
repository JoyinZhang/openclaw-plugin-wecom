import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import plugin from "../index.js";
import { createScheduleJobTool } from "../wecom/scheduler-tool.js";

function createConfig(rootDir) {
  return {
    channels: {
      wecom: {
        schedulerRoot: path.join(rootDir, "scheduler"),
        workspaceExportsRoot: path.join(rootDir, "exports"),
      },
    },
    agents: {
      list: [
        {
          id: "wecom-dm-01241",
          workspace: path.join(rootDir, "workspaces", "wecom-dm-01241"),
        },
      ],
    },
  };
}

function createTestPluginApi(input = {}) {
  return {
    id: "wecom",
    name: "wecom",
    source: "/fake/wecom",
    config: {},
    pluginConfig: {},
    runtime: {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    registerTool() {},
    registerHook() {},
    registerHttpRoute() {},
    registerChannel() {},
    registerGatewayMethod() {},
    registerCli() {},
    registerService() {},
    registerProvider() {},
    registerCommand() {},
    registerContextEngine() {},
    resolvePath(value) {
      return value;
    },
    on() {},
    ...input,
  };
}

describe("schedule_job tool", () => {
  let tempRoot = "";
  let config;

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "wecom-scheduler-tool-"));
    config = createConfig(tempRoot);
  });

  afterEach(async () => {
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("registers schedule_job alongside the base tools", () => {
    const registeredNames = [];
    const api = createTestPluginApi({
      config,
      registerTool(_tool, opts) {
        registeredNames.push(opts?.name ?? "");
      },
    });

    plugin.register(api);

    assert.deepEqual(registeredNames, ["wecom_mcp", "stage_browser_media", "schedule_job"]);
  });

  it("creates and lists jobs for the current agent", async () => {
    const tool = createScheduleJobTool()({
      agentId: "wecom-dm-01241",
      agentAccountId: "default",
      config,
    });

    const createResult = await tool.execute("tool-create", {
      action: "create",
      jobId: "daily-report",
      schedule: "0 9 * * *",
      entry: "/workspace/exports/jobs/daily-report/run.sh",
    });
    const createdPayload = JSON.parse(createResult.content[0].text);
    assert.equal(createdPayload.ok, true);
    assert.equal(createdPayload.job.jobId, "daily-report");

    const listResult = await tool.execute("tool-list", { action: "list" });
    const listPayload = JSON.parse(listResult.content[0].text);
    assert.equal(listPayload.ok, true);
    assert.equal(listPayload.jobs.length, 1);
    assert.equal(listPayload.jobs[0].jobId, "daily-report");
  });

  it("installs the managed scheduler cron block via a constrained host action", async () => {
    let installInput = null;
    const tool = createScheduleJobTool({
      async installCron(input) {
        installInput = input;
        return {
          changed: true,
          cronLine: "*/2 * * * * cd '/repo' && '/usr/bin/node' '/repo/scripts/wecom-scheduler-tick.js'",
          updatedCrontab: "# BEGIN OPENCLAW_WECOM_SCHEDULER\n...\n# END OPENCLAW_WECOM_SCHEDULER\n",
        };
      },
    })({
      agentId: "wecom-dm-01241",
      agentAccountId: "default",
      config,
    });

    const result = await tool.execute("tool-install", {
      action: "install_cron",
      tickSchedule: "*/2 * * * *",
    });
    const payload = JSON.parse(result.content[0].text);

    assert.equal(payload.ok, true);
    assert.equal(payload.action, "install_cron");
    assert.equal(payload.changed, true);
    assert.match(payload.cronLine, /^\*\/2 /);
    assert.equal(installInput.schedule, "*/2 * * * *");
  });

  it("runs due jobs immediately via the host-side tick pipeline", async () => {
    const tool = createScheduleJobTool({
      async runDueTick(input) {
        assert.equal(input.agentId, "wecom-dm-01241");
        return {
          jobsSeen: 1,
          jobsDue: 1,
          jobsRun: 1,
          outboxDelivered: 2,
          notificationsSent: 0,
        };
      },
    })({
      agentId: "wecom-dm-01241",
      agentAccountId: "default",
      config,
    });

    const result = await tool.execute("tool-run-due", {
      action: "run_due",
    });
    const payload = JSON.parse(result.content[0].text);

    assert.equal(payload.ok, true);
    assert.equal(payload.action, "run_due");
    assert.equal(payload.summary.jobsRun, 1);
    assert.equal(payload.summary.outboxDelivered, 2);
  });
});
