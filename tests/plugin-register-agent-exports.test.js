import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import plugin from "../index.js";
import {
  getEnsuredDynamicAgentIds,
  resetStateForTesting,
} from "../wecom/state.js";
import { ensureDynamicAgentListed } from "../wecom/workspace-template.js";
import { createJob, listJobs } from "../wecom/scheduler-store.js";
import { resetWsStateForTesting, setWsClient } from "../wecom/ws-state.js";

function createTestPluginApi(input = {}) {
  const hooks = new Map();
  const services = [];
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
    registerService(service) {
      services.push(service);
    },
    registerProvider() {},
    registerCommand() {},
    registerContextEngine() {},
    resolvePath(value) {
      return value;
    },
    on(name, handler) {
      hooks.set(name, handler);
    },
    hooks,
    services,
    ...input,
  };
}

describe("plugin register agent exports reconcile", () => {
  let originalStateDir;
  let stateDir;

  beforeEach(() => {
    originalStateDir = process.env.OPENCLAW_STATE_DIR;
    stateDir = mkdtempSync(join(tmpdir(), "wecom-register-exports-"));
    process.env.OPENCLAW_STATE_DIR = stateDir;
  });

  afterEach(async () => {
    if (originalStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = originalStateDir;
    }
    resetStateForTesting();
    await resetWsStateForTesting();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("registers configured agents without touching config or workspace files", async () => {
    const writes = [];
    const exportsRoot = join(stateDir, "exports-root");
    const workspaceRoot = join(stateDir, "workspace-root");
    const config = {
      channels: { wecom: { workspaceExportsRoot: exportsRoot } },
      agents: {
        list: [
          { id: "main", heartbeat: { every: "0m" } },
          { id: "wecom-dm-startup", workspace: workspaceRoot },
        ],
      },
    };
    const api = createTestPluginApi({
      config,
      runtime: {
        config: {
          writeConfigFile(nextConfig) {
            writes.push(JSON.parse(JSON.stringify(nextConfig)));
          },
        },
      },
    });

    plugin.register(api);

    const exportsDir = join(exportsRoot, "wecom-dm-startup");
    const importsDir = join(workspaceRoot, "imports");
    assert.equal(existsSync(exportsDir), false);
    assert.equal(existsSync(importsDir), false);
    assert.equal(config.agents.list[1].sandbox, undefined);
    assert.equal(writes.length, 0);
    assert.equal(getEnsuredDynamicAgentIds().has("wecom-dm-startup"), true);
    assert.deepEqual(api.services.map((service) => service.id), ["wecom-scheduler"]);

    await ensureDynamicAgentListed(
      "wecom-dm-startup",
      join(stateDir, "missing-template"),
      "main",
    );
    assert.equal(writes.length, 0);
  });

  it("executes a due message through the Gateway WebSocket service", async () => {
    const config = {
      channels: {
        wecom: {
          botId: "test-bot",
          secret: "test-secret",
          schedulerRoot: join(stateDir, "scheduler"),
          workspaceExportsRoot: join(stateDir, "exports"),
          sandboxUid: typeof process.getuid === "function" ? process.getuid() : 1000,
          sandboxGid: typeof process.getgid === "function" ? process.getgid() : 1000,
        },
      },
      agents: {
        list: [
          {
            id: "wecom-dm-scheduled-user",
            workspace: join(stateDir, "workspace"),
          },
        ],
      },
    };
    const runAt = new Date(Date.now() - 1_000);
    await createJob(
      {
        jobId: "gateway-message",
        runAt: runAt.toISOString(),
        message: "Gateway 定时消息",
        notifyOn: [],
      },
      {
        agentId: "wecom-dm-scheduled-user",
        accountId: "default",
        config,
        now: new Date(runAt.getTime() - 60_000),
      },
    );

    const api = createTestPluginApi({ config });
    plugin.register(api);
    const service = api.services.find((entry) => entry.id === "wecom-scheduler");
    assert.ok(service);

    await service.start({ stateDir });
    await service.stop();
    const [pendingJob] = await listJobs({ config, agentId: "wecom-dm-scheduled-user" });
    assert.equal(pendingJob.enabled, true);
    assert.equal(pendingJob.lastAttemptAt, undefined);

    const sends = [];
    setWsClient("default", {
      isConnected: true,
      async sendMessage(chatId, body) {
        sends.push({ chatId, body });
        return { headers: { req_id: "gateway-message-1" } };
      },
      disconnect() {},
    });

    await service.start({ stateDir });
    await service.stop();

    assert.deepEqual(sends, [
      {
        chatId: "scheduled-user",
        body: {
          msgtype: "markdown",
          markdown: { content: "Gateway 定时消息" },
        },
      },
    ]);
    const [job] = await listJobs({ config, agentId: "wecom-dm-scheduled-user" });
    assert.equal(job.enabled, false);
    assert.equal(job.lastExitCode, 0);
  });
});
