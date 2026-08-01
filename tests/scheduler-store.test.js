import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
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

  it("creates and lists a recurring message job for the current agent", async () => {
    const created = await createJob(
      {
        jobId: "daily-report",
        schedule: "0 9 * * *",
        message: "每天九点提醒我查看日报",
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
    assert.equal(created.kind, "message");
    assert.equal(created.message, "每天九点提醒我查看日报");
    assert.equal(created.entry, undefined);
    assert.match(created.nextRunAt, /^2026-05-28T/);

    const jobs = await listJobs({
      agentId: "wecom-dm-01241",
      config,
    });

    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].jobId, "daily-report");
    assert.equal(jobs[0].kind, "message");
    assert.equal(jobs[0].message, "每天九点提醒我查看日报");
  });

  it("writes a one-time script only inside the current agent exports directory", async () => {
    const script = "#!/bin/sh\nprintf '%s\\n' done\n";
    const runAt = "2026-08-01T10:00:00+08:00";
    const created = await createJob(
      {
        jobId: "once-report",
        runAt,
        script,
        entry: "/workspace/exports/jobs/another-agent/run.sh",
        notifyOn: [],
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-08-01T09:00:00+08:00"),
      },
    );

    const scriptPath = path.join(
      tempRoot,
      "exports",
      "wecom-dm-01241",
      "jobs",
      "once-report",
      "run.sh",
    );
    const scriptStat = await stat(scriptPath);
    assert.equal(created.kind, "script");
    assert.equal(created.entry, "/workspace/exports/jobs/once-report/run.sh");
    assert.equal(created.runAt, new Date(runAt).toISOString());
    assert.equal(created.nextRunAt, new Date(runAt).toISOString());
    assert.deepEqual(created.notifyOn, []);
    assert.equal(await readFile(scriptPath, "utf8"), script);
    assert.equal(scriptStat.mode & 0o777, 0o700);
    if (typeof process.getuid === "function") {
      assert.equal(scriptStat.uid, process.getuid());
      assert.equal(scriptStat.gid, process.getgid());
    }
  });

  it("keeps the same job id isolated between two agents", async () => {
    const createForAgent = (agentId, marker) =>
      createJob(
        {
          jobId: "same-id",
          runAt: "2026-08-01T10:00:00+08:00",
          script: `#!/bin/sh\nprintf '%s\\n' ${marker}\n`,
        },
        {
          agentId,
          config,
          now: new Date("2026-08-01T09:00:00+08:00"),
        },
      );

    await createForAgent("wecom-dm-01241", "first");
    await createForAgent("wecom-dm-05678", "second");

    const firstScript = await readFile(
      path.join(tempRoot, "exports", "wecom-dm-01241", "jobs", "same-id", "run.sh"),
      "utf8",
    );
    const secondScript = await readFile(
      path.join(tempRoot, "exports", "wecom-dm-05678", "jobs", "same-id", "run.sh"),
      "utf8",
    );
    assert.match(firstScript, /first/);
    assert.match(secondScript, /second/);
  });

  it("requires exactly one schedule mode and one content kind", async () => {
    const context = {
      agentId: "wecom-dm-01241",
      config,
      now: new Date("2026-08-01T09:00:00+08:00"),
    };

    await assert.rejects(
      createJob(
        {
          jobId: "two-times",
          schedule: "0 9 * * *",
          runAt: "2026-08-01T10:00:00+08:00",
          message: "提醒",
        },
        context,
      ),
      /exactly one of schedule or runAt/,
    );
    await assert.rejects(
      createJob({ jobId: "no-time", message: "提醒" }, context),
      /exactly one of schedule or runAt/,
    );
    await assert.rejects(
      createJob(
        {
          jobId: "two-kinds",
          schedule: "0 9 * * *",
          message: "提醒",
          script: "#!/bin/sh\ntrue\n",
        },
        context,
      ),
      /exactly one of message or script/,
    );
    await assert.rejects(
      createJob({ jobId: "no-content", schedule: "0 9 * * *" }, context),
      /exactly one of message or script/,
    );
    await assert.rejects(
      createJob({ jobId: "empty-content", schedule: "0 9 * * *", message: "   " }, context),
      /exactly one of message or script/,
    );
  });

  it("rejects past run times and scripts larger than 64 KiB", async () => {
    const context = {
      agentId: "wecom-dm-01241",
      config,
      now: new Date("2026-08-01T09:00:00+08:00"),
    };

    await assert.rejects(
      createJob(
        {
          jobId: "past",
          runAt: "2026-08-01T08:59:59+08:00",
          message: "提醒",
        },
        context,
      ),
      /runAt must be in the future/,
    );
    await assert.rejects(
      createJob(
        {
          jobId: "large-script",
          runAt: "2026-08-01T10:00:00+08:00",
          script: "x".repeat(64 * 1024 + 1),
        },
        context,
      ),
      /script must not exceed 65536 bytes/,
    );
  });

  it("enforces the minimum schedule interval", async () => {
    await assert.rejects(
      createJob(
        {
          jobId: "too-frequent",
          schedule: "* * * * *",
          message: "提醒",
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
