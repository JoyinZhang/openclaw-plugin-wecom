import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import plugin from "../index.js";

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
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("reconciles existing non-main agent exports binds at plugin startup", () => {
    const writes = [];
    const exportsRoot = join(stateDir, "exports-root");
    const config = {
      channels: { wecom: { workspaceExportsRoot: exportsRoot } },
      agents: {
        list: [{ id: "main", heartbeat: {} }, { id: "wecom-dm-startup", heartbeat: {} }],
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
    const importsDir = "/data/openclaw/workspaces/wecom-dm-startup/imports";
    const expectedBind = exportsDir + ":/workspace/exports:rw";
    const expectedImportsBind = importsDir + ":/workspace/imports:rw";
    assert.equal(existsSync(exportsDir), true);
    assert.equal(existsSync(importsDir), true);
    assert.equal((statSync(exportsDir).mode & 0o777), 0o700);
    assert.equal((statSync(importsDir).mode & 0o777), 0o700);
    assert.deepEqual(config.agents.list[1].sandbox.docker.binds, [expectedBind, expectedImportsBind]);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].agents.list[1].sandbox.docker.binds, [expectedBind, expectedImportsBind]);
  });
});
