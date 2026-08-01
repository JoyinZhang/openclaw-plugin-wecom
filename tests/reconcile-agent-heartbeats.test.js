import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";

const SCRIPT_PATH = fileURLToPath(new URL("../scripts/reconcile-agent-heartbeats.js", import.meta.url));

describe("reconcile-agent-heartbeats script", () => {
  let tempRoot = "";
  let configPath = "";

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "wecom-heartbeat-migration-"));
    configPath = path.join(tempRoot, "openclaw.json");
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  it("previews without writing and atomically applies exact heartbeat rules", async () => {
    const original = {
      agents: {
        list: [
          { id: "main", heartbeat: {} },
          { id: "wecom-dm-empty", heartbeat: {} },
          { id: "wecom-dm-custom", heartbeat: { every: "5m" } },
          { id: "research", heartbeat: {} },
        ],
      },
    };
    await writeFile(configPath, `${JSON.stringify(original, null, 2)}\n`, "utf8");
    await chmod(configPath, 0o600);

    const dryRun = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--config", configPath, "--dry-run"],
      { encoding: "utf8" },
    );
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), original);

    const applied = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--config", configPath],
      { encoding: "utf8" },
    );
    assert.equal(applied.status, 0, applied.stderr);
    const migrated = JSON.parse(await readFile(configPath, "utf8"));
    assert.deepEqual(
      migrated.agents.list,
      [
        { id: "main", heartbeat: { every: "0m" } },
        { id: "wecom-dm-empty" },
        { id: "wecom-dm-custom", heartbeat: { every: "5m" } },
        { id: "research", heartbeat: {} },
      ],
    );
    // 原子替换后必须保留包含凭据的配置文件权限。
    assert.equal((await stat(configPath)).mode & 0o777, 0o600);
  });

  it("accepts JSON5 comments and trailing commas", async () => {
    await writeFile(
      configPath,
      `{
        // OpenClaw 配置允许 JSON5 注释。
        agents: {
          list: [
            { id: "main", heartbeat: {}, },
            { id: "wecom-dm-json5", heartbeat: {}, },
          ],
        },
      }\n`,
      "utf8",
    );

    const applied = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--config", configPath],
      { encoding: "utf8" },
    );
    assert.equal(applied.status, 0, applied.stderr);
    assert.deepEqual(
      JSON.parse(await readFile(configPath, "utf8")).agents.list,
      [
        { id: "main", heartbeat: { every: "0m" } },
        { id: "wecom-dm-json5" },
      ],
    );
  });

  it("rejects include-based configs instead of silently skipping agents", async () => {
    await writeFile(
      configPath,
      `{
        "$include": "./agents.json"
      }\n`,
      "utf8",
    );

    const applied = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--config", configPath],
      { encoding: "utf8" },
    );
    assert.notEqual(applied.status, 0);
    assert.match(applied.stderr, /\$include is not supported/);
  });

  it("rejects a missing --config value", () => {
    const applied = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--config"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          OPENCLAW_CONFIG_PATH: path.join(tempRoot, "must-not-be-read.json"),
        },
      },
    );
    assert.notEqual(applied.status, 0);
    assert.match(applied.stderr, /--config requires a path/);
  });
});
