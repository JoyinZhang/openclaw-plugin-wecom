import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildSchedulerSandboxDockerRunArgs,
  schedulerRunnerTesting,
} from "../wecom/sandbox-job-runner.js";

function createConfig(rootDir) {
  return {
    agents: {
      defaults: {
        sandbox: {
          workspaceAccess: "rw",
          docker: {
            image: "openclaw-sandbox:bookworm-slim",
            containerPrefix: "openclaw-sbx-",
            workdir: "/workspace",
            readOnlyRoot: true,
            tmpfs: ["/tmp", "/var/tmp", "/run"],
            network: "none",
            capDrop: ["ALL"],
            env: { LANG: "C.UTF-8" },
            binds: ["/data/shared:/data/shared:ro"],
          },
        },
      },
      list: [
        {
          id: "wecom-dm-01241",
          workspace: path.join(rootDir, "workspaces", "wecom-dm-01241"),
          sandbox: {
            workspaceAccess: "rw",
            docker: {
              user: "1000:1000",
              binds: [
                `${path.join(rootDir, "exports", "wecom-dm-01241") }:/workspace/exports:rw`,
                `${path.join(rootDir, "workspaces", "wecom-dm-01241", "imports") }:/workspace/imports:rw`,
              ],
            },
          },
        },
      ],
    },
  };
}

describe("sandbox job runner", () => {
  it("builds one-off docker run args from sandbox config and runtime paths", () => {
    const rootDir = "/tmp/wecom-runner";
    const config = createConfig(rootDir);
    const runtimePaths = {
      workspaceDir: path.join(rootDir, "workspaces", "wecom-dm-01241"),
      exportsDir: path.join(rootDir, "exports", "wecom-dm-01241"),
      importsDir: path.join(rootDir, "workspaces", "wecom-dm-01241", "imports"),
    };

    const args = buildSchedulerSandboxDockerRunArgs({
      config,
      agentId: "wecom-dm-01241",
      jobId: "daily-report",
      entry: "/workspace/exports/jobs/daily-report/run.sh",
      runtimePaths,
      timeoutSec: 600,
    });

    assert.deepEqual(args.slice(0, 3), ["run", "--rm", "--name"]);
    assert.ok(args.includes("openclaw-sbx-job-wecom-dm-01241-daily-report"));
    assert.ok(args.includes("--read-only"));
    assert.ok(args.includes("--network"));
    assert.ok(args.includes("none"));
    assert.ok(args.includes("--user"));
    assert.ok(args.includes("1000:1000"));
    assert.ok(args.includes("--workdir"));
    assert.ok(args.includes("/workspace"));
    assert.ok(args.includes("-v"));
    assert.ok(args.includes(`${runtimePaths.workspaceDir}:/workspace:z`));
    assert.ok(args.includes(`${path.join(rootDir, "exports", "wecom-dm-01241") }:/workspace/exports:rw`));
    assert.ok(args.includes(`${path.join(rootDir, "workspaces", "wecom-dm-01241", "imports") }:/workspace/imports:rw`));
    assert.ok(args.includes("openclaw-sandbox:bookworm-slim"));
    assert.ok(args.includes("timeout"));
    assert.ok(args.includes("600"));
    assert.ok(args.includes("/workspace/exports/jobs/daily-report/run.sh"));
  });

  it("derives runtime sandbox config with OpenClaw-like defaults", () => {
    const cfg = schedulerRunnerTesting.resolveSchedulerSandboxConfig({
      config: {
        agents: {
          list: [{ id: "main" }],
        },
      },
      agentId: "main",
    });

    assert.equal(cfg.workspaceAccess, "none");
    assert.equal(cfg.docker.image, "openclaw-sandbox:bookworm-slim");
    assert.equal(cfg.docker.workdir, "/workspace");
    assert.equal(cfg.docker.network, "none");
    assert.deepEqual(cfg.docker.capDrop, ["ALL"]);
  });
});
