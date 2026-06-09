import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  createJob,
  listJobs,
  schedulerStoreTesting,
} from "../wecom/scheduler-store.js";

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

describe("scheduler store", () => {
  let tempRoot = "";
  let config;

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "wecom-scheduler-store-"));
    config = createConfig(tempRoot);
  });

  afterEach(async () => {
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("creates and lists a persisted job for the current agent", async () => {
    const created = await createJob(
      {
        jobId: "daily-report",
        schedule: "0 9 * * *",
        entry: "/workspace/exports/jobs/daily-report/run.sh",
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T01:45:00+08:00"),
      },
    );

    assert.equal(created.jobId, "daily-report");
    assert.equal(created.agentId, "wecom-dm-01241");
    assert.equal(created.accountId, "default");
    assert.equal(created.notifyTarget, "session-default");
    assert.match(created.nextRunAt, /^2026-05-28T/);

    const jobs = await listJobs({
      agentId: "wecom-dm-01241",
      config,
    });

    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].jobId, "daily-report");
    assert.equal(jobs[0].entry, "/workspace/exports/jobs/daily-report/run.sh");
  });

  it("rejects entries outside the allowed exports jobs root", async () => {
    await assert.rejects(
      createJob(
        {
          jobId: "escape",
          schedule: "0 9 * * *",
          entry: "/workspace/run.sh",
        },
        {
          agentId: "wecom-dm-01241",
          config,
        },
      ),
      /entry must stay under \/workspace\/exports\/jobs\//,
    );
  });

  it("enforces the minimum schedule interval", async () => {
    await assert.rejects(
      createJob(
        {
          jobId: "too-frequent",
          schedule: "* * * * *",
          entry: "/workspace/exports/jobs/too-frequent/run.sh",
        },
        {
          agentId: "wecom-dm-01241",
          config,
        },
      ),
      /minimum supported interval is 5 minutes/,
    );
  });

  it("maps container media paths back to host paths", () => {
    const resolved = schedulerStoreTesting.resolveHostPathFromContainerPath({
      containerPath: "/workspace/exports/jobs/daily-report/output/report.xlsx",
      workspaceDir: path.join(tempRoot, "workspaces", "wecom-dm-01241"),
      exportsDir: path.join(tempRoot, "exports", "wecom-dm-01241"),
      importsDir: path.join(tempRoot, "workspaces", "wecom-dm-01241", "imports"),
    });

    assert.equal(
      resolved,
      path.join(tempRoot, "exports", "wecom-dm-01241", "jobs", "daily-report", "output", "report.xlsx"),
    );
  });
});
