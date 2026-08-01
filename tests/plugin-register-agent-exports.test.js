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

function createTestPluginApi(input = {}) {
  const hooks = new Map();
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
    on(name, handler) {
      hooks.set(name, handler);
    },
    hooks,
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

  afterEach(() => {
    if (originalStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = originalStateDir;
    }
    resetStateForTesting();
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

    await ensureDynamicAgentListed(
      "wecom-dm-startup",
      join(stateDir, "missing-template"),
      "main",
    );
    assert.equal(writes.length, 0);
  });
});
