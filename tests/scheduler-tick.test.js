import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createJob, listJobs } from "../wecom/scheduler-store.js";
import { runSchedulerTick, schedulerTickTesting } from "../wecom/scheduler-tick.js";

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
      ],
    },
  };
}

describe("scheduler tick", () => {
  let tempRoot = "";
  let config;

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "wecom-scheduler-tick-"));
    config = createConfig(tempRoot);
  });

  afterEach(async () => {
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("runs due jobs, flushes outbox messages, and advances nextRunAt", async () => {
    await createJob(
      {
        jobId: "daily-report",
        schedule: "0 9 * * *",
        script: "#!/bin/sh\ntrue\n",
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T08:45:00+08:00"),
      },
    );

    const sentTexts = [];
    const sentMedia = [];
    const runnerCalls = [];

    const summary = await runSchedulerTick({
      config,
      now: new Date("2026-05-28T09:00:00+08:00"),
      async runJob({ job, paths }) {
        runnerCalls.push({ jobId: job.jobId, paths });
        await mkdir(path.join(paths.exportsDir, "jobs", job.jobId, "output"), {
          recursive: true,
        });
        await writeFile(
          path.join(paths.exportsDir, "jobs", job.jobId, "output", "report.xlsx"),
          Buffer.from("xlsx"),
        );
        await mkdir(path.join(paths.exportsDir, "outbox", job.jobId), {
          recursive: true,
        });
        await writeFile(
          path.join(paths.exportsDir, "outbox", job.jobId, "001.json"),
          `${JSON.stringify({ type: "text", text: "日报已生成" })}\n`,
          "utf8",
        );
        await writeFile(
          path.join(paths.exportsDir, "outbox", job.jobId, "002.json"),
          `${JSON.stringify({
            type: "media",
            text: "附件如下",
            mediaUrl: "/workspace/exports/jobs/daily-report/output/report.xlsx",
          })}\n`,
          "utf8",
        );
        return { exitCode: 0 };
      },
      async sendText(payload) {
        sentTexts.push(payload);
        return { messageId: `text-${sentTexts.length}` };
      },
      async sendMedia(payload) {
        sentMedia.push(payload);
        return { messageId: `media-${sentMedia.length}` };
      },
    });

    assert.equal(summary.jobsRun, 1);
    assert.equal(summary.outboxDelivered, 2);
    assert.equal(runnerCalls.length, 1);
    assert.equal(sentTexts.length, 1);
    assert.equal(sentTexts[0].to, "wecom:01241");
    assert.equal(sentTexts[0].text, "日报已生成");
    assert.equal(sentMedia.length, 1);
    assert.equal(sentMedia[0].to, "wecom:01241");
    assert.equal(sentMedia[0].text, "附件如下");
    assert.equal(
      sentMedia[0].mediaUrl,
      path.join(tempRoot, "exports", "wecom-dm-01241", "jobs", "daily-report", "output", "report.xlsx"),
    );

    const jobs = await listJobs({
      agentId: "wecom-dm-01241",
      config,
    });
    assert.equal(jobs.length, 1);
    assert.match(String(jobs[0].lastRunAt), /^2026-05-28T01:00:00/);
    assert.match(String(jobs[0].nextRunAt), /^2026-05-29T01:00:00/);
    assert.equal(jobs[0].lastExitCode, 0);

    const ack = JSON.parse(
      await readFile(
        path.join(tempRoot, "exports", "wecom-dm-01241", "outbox", "daily-report", "acks", "001.json"),
        "utf8",
      ),
    );
    assert.equal(ack.ok, true);
  });

  it("skips jobs that are not due yet", async () => {
    await createJob(
      {
        jobId: "daily-report",
        schedule: "0 9 * * *",
        script: "#!/bin/sh\ntrue\n",
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T08:00:00+08:00"),
      },
    );

    let runCount = 0;
    const summary = await runSchedulerTick({
      config,
      now: new Date("2026-05-28T08:30:00+08:00"),
      async runJob() {
        runCount += 1;
        return { exitCode: 0 };
      },
      async sendText() {
        throw new Error("sendText should not be called");
      },
      async sendMedia() {
        throw new Error("sendMedia should not be called");
      },
    });

    assert.equal(summary.jobsRun, 0);
    assert.equal(summary.outboxDelivered, 0);
    assert.equal(runCount, 0);
  });

  it("sends failure notifications to the default session target", async () => {
    await createJob(
      {
        jobId: "daily-report",
        schedule: "0 9 * * *",
        script: "#!/bin/sh\ntrue\n",
        notifyOn: ["failure"],
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T08:45:00+08:00"),
      },
    );

    const notifications = [];

    const summary = await runSchedulerTick({
      config,
      now: new Date("2026-05-28T09:00:00+08:00"),
      async runJob() {
        return { exitCode: 2, error: "boom" };
      },
      async sendText(payload) {
        notifications.push(payload);
        return { messageId: `text-${notifications.length}` };
      },
      async sendMedia() {
        throw new Error("sendMedia should not be called");
      },
    });

    assert.equal(summary.jobsRun, 1);
    assert.equal(summary.notificationsSent, 1);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].to, "wecom:01241");
    assert.match(notifications[0].text, /任务 daily-report 执行失败/);
    assert.match(notifications[0].text, /boom/);
  });
});

describe("scheduler tick helpers", () => {
  it("derives default notify targets from dynamic agent ids", () => {
    assert.equal(
      schedulerTickTesting.resolveDefaultNotifyTargetFromAgentId("wecom-dm-01241"),
      "wecom:01241",
    );
    assert.equal(
      schedulerTickTesting.resolveDefaultNotifyTargetFromAgentId("wecom-group-wr12345"),
      "wecom:group:wr12345",
    );
    assert.equal(
      schedulerTickTesting.resolveDefaultNotifyTargetFromAgentId("main"),
      "",
    );
  });
});
