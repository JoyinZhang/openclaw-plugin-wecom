import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import plugin from "../index.js";
import { createScheduleJobTool } from "../wecom/scheduler-tool.js";
import { createJob, listJobs } from "../wecom/scheduler-store.js";

function createConfig(rootDir) {
  return {
    channels: {
      wecom: {
        schedulerRoot: path.join(rootDir, "scheduler"),
        workspaceExportsRoot: path.join(rootDir, "exports"),
        sandboxUid: typeof process.getuid === "function" ? process.getuid() : 1000,
        sandboxGid: typeof process.getgid === "function" ? process.getgid() : 1000,
      },
    },
    agents: {
      list: [
        {
          id: "wecom-dm-01241",
          workspace: path.join(rootDir, "workspaces", "wecom-dm-01241"),
        },
        {
          id: "wecom-dm-05678",
          workspace: path.join(rootDir, "workspaces", "wecom-dm-05678"),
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

  it("uses only the contextual plugin WeCom MCP tool", () => {
    let wecomMcpFactory;
    let registeredChannel;
    const api = createTestPluginApi({
      config,
      registerTool(tool, opts) {
        if (opts?.name === "wecom_mcp") {
          wecomMcpFactory = tool;
        }
      },
      registerChannel(registration) {
        registeredChannel = registration?.plugin ?? registration;
      },
    });

    plugin.register(api);

    assert.equal(typeof wecomMcpFactory, "function");
    assert.equal(registeredChannel?.agentTools, undefined);
    assert.equal(
      wecomMcpFactory({ messageChannel: "wecom", agentId: "wecom-dm-00252" })?.name,
      "wecom_mcp",
    );
  });

  it("adds scheduler guidance only to WeCom prompts", () => {
    // 保存插件注册的提示词 Hook，直接验证 Agent 实际接收的系统上下文。
    let promptHook;
    const api = createTestPluginApi({
      config,
      on(name, handler) {
        if (name === "before_prompt_build") {
          promptHook = handler;
        }
      },
    });

    plugin.register(api);

    assert.equal(typeof promptHook, "function");
    // 企微上下文必须明确工具入口和不可绕过的管理员边界。
    const wecomResult = promptHook({}, {
      channelId: "wecom",
      agentId: "wecom-dm-01241",
    });
    const guidance = wecomResult?.appendSystemContext ?? "";
    assert.match(guidance, /schedule_job/);
    assert.match(guidance, /confirmation containing only the scheduled time/i);
    assert.match(
      guidance,
      /MUST NOT include any scheduled message or script content, even if that content appeared in the user's request/i,
    );
    assert.match(guidance, /cron/i);
    assert.match(guidance, /install_cron/);
    assert.match(guidance, /run_due/);
    assert.match(guidance, /exec/i);
    assert.match(guidance, /heredoc/i);
    assert.match(guidance, /\/workspace/);
    assert.match(guidance, /Do NOT assume \/workspace is a host path/i);

    assert.equal(promptHook({}, { channelId: "telegram", agentId: "main" }), undefined);
  });

  it("exposes only current-agent scheduler actions", () => {
    const tool = createScheduleJobTool()({
      agentId: "wecom-dm-01241",
      agentAccountId: "default",
      config,
    });

    assert.deepEqual(
      tool.parameters.properties.action.enum,
      ["create", "list", "disable", "enable", "delete"],
    );
    assert.equal(tool.parameters.properties.agentId, undefined);
    assert.equal(tool.parameters.properties.notifyTarget, undefined);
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
      runAt: new Date(Date.now() + 60_000).toISOString(),
      message: "查看日报",
    });
    // 创建结果的模型可见文本不得回显任务正文，避免当前轮提前执行定时内容。
    const createInstruction = createResult.content[0].text;
    assert.doesNotMatch(createInstruction, /查看日报/);
    assert.match(createInstruction, /do not send, repeat, paraphrase, or perform/i);
    // 结构化详情仍保留任务创建结果，供宿主侧诊断和展示使用。
    assert.equal(createResult.details.ok, true);
    assert.equal(createResult.details.job.jobId, "daily-report");
    // 持久化任务必须保留原始正文，确保到点后仍发送正确内容。
    const [createdJob] = await listJobs({ config, agentId: "wecom-dm-01241" });
    assert.equal(createdJob.message, "查看日报");

    const listResult = await tool.execute("tool-list", { action: "list" });
    const listPayload = JSON.parse(listResult.content[0].text);
    assert.equal(listPayload.ok, true);
    assert.equal(listPayload.jobs.length, 1);
    assert.equal(listPayload.jobs[0].jobId, "daily-report");
  });

  it("disables, enables, and deletes a job owned by the current agent", async () => {
    const tool = createScheduleJobTool()({
      agentId: "wecom-dm-01241",
      agentAccountId: "default",
      config,
    });

    await tool.execute("tool-create", {
      action: "create",
      jobId: "daily-report",
      schedule: "0 9 * * *",
      message: "查看日报",
    });

    const disabled = JSON.parse(
      (await tool.execute("tool-disable", { action: "disable", jobId: "daily-report" })).content[0].text,
    );
    assert.equal(disabled.ok, true);
    assert.equal(disabled.job.enabled, false);

    const enabled = JSON.parse(
      (await tool.execute("tool-enable", { action: "enable", jobId: "daily-report" })).content[0].text,
    );
    assert.equal(enabled.ok, true);
    assert.equal(enabled.job.enabled, true);

    const deleted = JSON.parse(
      (await tool.execute("tool-delete", { action: "delete", jobId: "daily-report" })).content[0].text,
    );
    assert.equal(deleted.ok, true);
    assert.equal(deleted.job.jobId, "daily-report");
    assert.deepEqual(await listJobs({ config, agentId: "wecom-dm-01241" }), []);
  });

  it("cannot see or modify a job owned by another agent", async () => {
    await createJob(
      {
        jobId: "private-report",
        schedule: "0 9 * * *",
        message: "第二个 Agent 的提醒",
      },
      {
        agentId: "wecom-dm-05678",
        accountId: "default",
        config,
        now: new Date("2026-05-28T01:45:00+08:00"),
      },
    );

    const tool = createScheduleJobTool()({
      agentId: "wecom-dm-01241",
      agentAccountId: "default",
      config,
    });

    const listed = JSON.parse(
      (await tool.execute("tool-list", { action: "list" })).content[0].text,
    );
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.jobs, []);

    const disabled = JSON.parse(
      (await tool.execute("tool-disable", { action: "disable", jobId: "private-report" })).content[0].text,
    );
    assert.equal(disabled.ok, false);

    const foreignJobs = await listJobs({ config, agentId: "wecom-dm-05678" });
    assert.equal(foreignJobs.length, 1);
    assert.equal(foreignJobs[0].enabled, true);
  });

  it("rejects former administrator actions without invoking their dependencies", async () => {
    let administratorCalls = 0;
    const tool = createScheduleJobTool({
      async installCron() {
        administratorCalls += 1;
      },
      async runDueTick() {
        administratorCalls += 1;
      },
    })({
      agentId: "wecom-dm-01241",
      agentAccountId: "default",
      config,
    });

    const install = JSON.parse(
      (await tool.execute("tool-install", { action: "install_cron" })).content[0].text,
    );
    const runDue = JSON.parse(
      (await tool.execute("tool-run-due", { action: "run_due" })).content[0].text,
    );
    assert.equal(install.ok, false);
    assert.equal(runDue.ok, false);
    assert.equal(administratorCalls, 0);
  });
});
