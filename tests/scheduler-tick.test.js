import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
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

/** 使用系统 flock 持有指定锁，依赖 stdin 保持打开；调用方结束 stdin 后等待子进程退出。 */
async function holdExternalFlock(lockPath) {
  const holder = spawn(
    "/usr/bin/flock",
    [lockPath, "/bin/sh", "-c", "printf 'locked\\n'; cat >/dev/null"],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  await once(holder.stdout, "data");
  return holder;
}

/** 释放测试持有的系统锁，依赖 holdExternalFlock 返回的活跃子进程。 */
async function releaseExternalFlock(holder) {
  const exited = once(holder, "exit");
  holder.stdin.end();
  await exited;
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
          `${JSON.stringify({
            type: "text",
            text: "日报已生成",
            to: "wecom:another-user",
            accountId: "another-account",
          })}\n`,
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
    assert.equal(sentTexts[0].to, "wecom:user:01241");
    assert.equal(sentTexts[0].text, "日报已生成");
    assert.equal(sentTexts[0].accountId, "default");
    assert.equal(sentMedia.length, 1);
    assert.equal(sentMedia[0].to, "wecom:user:01241");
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

  it("rejects remote and host-absolute outbox media references", async () => {
    await createJob(
      {
        jobId: "local-media-only",
        schedule: "0 9 * * *",
        script: "#!/bin/sh\ntrue\n",
        notifyOn: [],
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T08:45:00+08:00"),
      },
    );

    // 记录是否有不受信任媒体引用越过 scheduler 边界。
    const sentMedia = [];
    const summary = await runSchedulerTick({
      config,
      now: new Date("2026-05-28T09:00:00+08:00"),
      async runJob({ job, paths }) {
        // 两类危险引用分别覆盖 SSRF 和宿主绝对路径读取。
        const outboxDirectory = path.join(paths.exportsDir, "outbox", job.jobId);
        await mkdir(outboxDirectory, { recursive: true });
        await writeFile(
          path.join(outboxDirectory, "001.json"),
          `${JSON.stringify({ type: "media", mediaUrl: "http://127.0.0.1/internal" })}\n`,
          "utf8",
        );
        await writeFile(
          path.join(outboxDirectory, "002.json"),
          `${JSON.stringify({ type: "media", mediaUrl: "/etc/passwd" })}\n`,
          "utf8",
        );
        return { exitCode: 0 };
      },
      async sendText() {
        throw new Error("sendText should not be called");
      },
      async sendMedia(payload) {
        sentMedia.push(payload);
        return { messageId: "unsafe" };
      },
    });

    assert.equal(summary.outboxDelivered, 0);
    assert.deepEqual(sentMedia, []);
    // 两个安全拒绝结果均应落盘，便于排查未进入发送阶段的原因。
    const ackDirectory = path.join(
      tempRoot,
      "exports",
      "wecom-dm-01241",
      "outbox",
      "local-media-only",
      "acks",
    );
    for (const fileName of ["001.json", "002.json"]) {
      const ack = JSON.parse(await readFile(path.join(ackDirectory, fileName), "utf8"));
      assert.equal(ack.ok, false);
      assert.match(ack.error, /\/workspace\//);
    }
  });

  it("does not replay an unchanged acknowledged outbox message", async () => {
    await createJob(
      {
        jobId: "no-replay",
        schedule: "0 9 * * *",
        script: "#!/bin/sh\ntrue\n",
        notifyOn: [],
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T08:45:00+08:00"),
      },
    );

    let runCount = 0;
    const sentTexts = [];
    const runTick = (now) =>
      runSchedulerTick({
        config,
        now,
        async runJob({ job, paths }) {
          runCount += 1;
          if (runCount === 1) {
            await mkdir(path.join(paths.exportsDir, "outbox", job.jobId), {
              recursive: true,
            });
            await writeFile(
              path.join(paths.exportsDir, "outbox", job.jobId, "001.json"),
              `${JSON.stringify({ type: "text", text: "只发送一次" })}\n`,
              "utf8",
            );
          }
          return { exitCode: 0 };
        },
        async sendText(payload) {
          sentTexts.push(payload);
          return { messageId: `text-${sentTexts.length}` };
        },
        async sendMedia() {
          throw new Error("sendMedia should not be called");
        },
      });

    const first = await runTick(new Date("2026-05-28T09:00:00+08:00"));
    const second = await runTick(new Date("2026-05-29T09:00:00+08:00"));

    assert.equal(first.outboxDelivered, 1);
    assert.equal(second.outboxDelivered, 0);
    assert.equal(sentTexts.length, 1);
  });

  it("does not retry an outbox delivery with an uncertain result", async () => {
    await createJob(
      {
        jobId: "uncertain-delivery",
        schedule: "0 9 * * *",
        script: "#!/bin/sh\ntrue\n",
        notifyOn: [],
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T08:45:00+08:00"),
      },
    );

    // 首次 runner 创建一次消息，后续 occurrence 不重写源文件。
    let runCount = 0;
    // sendText 调用次数用于证明不确定结果不会自动重发。
    let sendCount = 0;
    // sendText 内观察到的 durable claim 状态。
    const observedClaimStates = [];
    const runTick = (now) =>
      runSchedulerTick({
        config,
        now,
        async runJob({ job, paths }) {
          runCount += 1;
          if (runCount === 1) {
            const outboxDirectory = path.join(paths.exportsDir, "outbox", job.jobId);
            await mkdir(outboxDirectory, { recursive: true });
            await writeFile(
              path.join(outboxDirectory, "001.json"),
              `${JSON.stringify({ type: "text", text: "可能已送达" })}\n`,
              "utf8",
            );
          }
          return { exitCode: 0 };
        },
        async sendText() {
          sendCount += 1;
          const ackPath = path.join(
            tempRoot,
            "exports",
            "wecom-dm-01241",
            "outbox",
            "uncertain-delivery",
            "acks",
            "001.json",
          );
          const claim = JSON.parse(await readFile(ackPath, "utf8"));
          observedClaimStates.push(claim.deliveryState);
          throw new Error("delivery result unknown");
        },
        async sendMedia() {
          throw new Error("sendMedia should not be called");
        },
      });

    await runTick(new Date("2026-05-28T09:00:00+08:00"));
    const second = await runTick(new Date("2026-05-29T09:00:00+08:00"));

    assert.equal(sendCount, 1);
    assert.deepEqual(observedClaimStates, ["claimed"]);
    assert.equal(second.outboxDelivered, 0);
  });

  it("delivers a rewritten outbox file even when its name is unchanged", async () => {
    await createJob(
      {
        jobId: "rewritten-outbox",
        schedule: "0 9 * * *",
        script: "#!/bin/sh\ntrue\n",
        notifyOn: [],
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T08:45:00+08:00"),
      },
    );

    let runCount = 0;
    const sentTexts = [];
    const runTick = (now) =>
      runSchedulerTick({
        config,
        now,
        async runJob({ job, paths }) {
          runCount += 1;
          await mkdir(path.join(paths.exportsDir, "outbox", job.jobId), { recursive: true });
          await writeFile(
            path.join(paths.exportsDir, "outbox", job.jobId, "001.json"),
            `${JSON.stringify({ type: "text", text: `第${runCount}次` })}\n`,
            "utf8",
          );
          return { exitCode: 0 };
        },
        async sendText(payload) {
          sentTexts.push(payload.text);
          return { messageId: `text-${sentTexts.length}` };
        },
        async sendMedia() {
          throw new Error("sendMedia should not be called");
        },
      });

    await runTick(new Date("2026-05-28T09:00:00+08:00"));
    await runTick(new Date("2026-05-29T09:00:00+08:00"));

    assert.deepEqual(sentTexts, ["第1次", "第2次"]);
  });

  it("does not follow a symlinked outbox root", async () => {
    await createJob(
      {
        jobId: "linked-outbox",
        schedule: "0 9 * * *",
        script: "#!/bin/sh\ntrue\n",
        notifyOn: [],
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T08:45:00+08:00"),
      },
    );

    let sendCount = 0;
    const outsideOutbox = path.join(tempRoot, "outside-outbox");
    const summary = await runSchedulerTick({
      config,
      now: new Date("2026-05-28T09:00:00+08:00"),
      async runJob({ job, paths }) {
        await mkdir(path.join(outsideOutbox, job.jobId), { recursive: true });
        await writeFile(
          path.join(outsideOutbox, job.jobId, "001.json"),
          `${JSON.stringify({ type: "text", text: "不能发送" })}\n`,
          "utf8",
        );
        await symlink(outsideOutbox, path.join(paths.exportsDir, "outbox"), "dir");
        return { exitCode: 0 };
      },
      async sendText() {
        sendCount += 1;
        return { messageId: "unexpected" };
      },
      async sendMedia() {
        throw new Error("sendMedia should not be called");
      },
    });

    assert.equal(summary.outboxDelivered, 0);
    assert.equal(sendCount, 0);
    await assert.rejects(
      readFile(path.join(outsideOutbox, "linked-outbox", "acks", "001.json"), "utf8"),
      /ENOENT/,
    );
  });

  it("does not follow a symlinked outbox ack directory", async () => {
    await createJob(
      {
        jobId: "linked-acks",
        schedule: "0 9 * * *",
        script: "#!/bin/sh\ntrue\n",
        notifyOn: [],
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T08:45:00+08:00"),
      },
    );

    let sendCount = 0;
    const outsideAcks = path.join(tempRoot, "outside-acks");
    const summary = await runSchedulerTick({
      config,
      now: new Date("2026-05-28T09:00:00+08:00"),
      async runJob({ job, paths }) {
        const outboxDirectory = path.join(paths.exportsDir, "outbox", job.jobId);
        await mkdir(outboxDirectory, { recursive: true });
        await mkdir(outsideAcks, { recursive: true });
        await writeFile(
          path.join(outboxDirectory, "001.json"),
          `${JSON.stringify({ type: "text", text: "不能发送" })}\n`,
          "utf8",
        );
        await symlink(outsideAcks, path.join(outboxDirectory, "acks"), "dir");
        return { exitCode: 0 };
      },
      async sendText() {
        sendCount += 1;
        return { messageId: "unexpected" };
      },
      async sendMedia() {
        throw new Error("sendMedia should not be called");
      },
    });

    assert.equal(summary.outboxDelivered, 0);
    assert.equal(sendCount, 0);
    await assert.rejects(readFile(path.join(outsideAcks, "001.json"), "utf8"), /ENOENT/);
  });

  it("persists a recurring claim before sending", async () => {
    await createJob(
      {
        jobId: "claimed-recurring",
        schedule: "0 9 * * *",
        message: "先推进再发送",
        notifyOn: [],
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T08:45:00+08:00"),
      },
    );

    // sendText 内读取到的记录代表外部副作用发生前已持久化的 claim。
    let observedBeforeSend;
    await runSchedulerTick({
      config,
      now: new Date("2026-05-28T09:00:00+08:00"),
      async runJob() {
        throw new Error("runJob should not be called");
      },
      async sendText() {
        [observedBeforeSend] = await listJobs({ agentId: "wecom-dm-01241", config });
        return { messageId: "claimed-recurring" };
      },
      async sendMedia() {
        throw new Error("sendMedia should not be called");
      },
    });

    assert.equal(observedBeforeSend.lastAttemptAt, "2026-05-28T01:00:00.000Z");
    assert.equal(observedBeforeSend.nextRunAt, "2026-05-29T01:00:00.000Z");
  });

  it("sends a one-time message directly and disables it after the first attempt", async () => {
    await createJob(
      {
        jobId: "meeting-reminder",
        runAt: "2026-05-28T09:00:00+08:00",
        message: "该开会了",
        notifyOn: [],
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T08:45:00+08:00"),
      },
    );

    let runCount = 0;
    const sentTexts = [];
    const runTick = () =>
      runSchedulerTick({
        config,
        now: new Date("2026-05-28T09:00:00+08:00"),
        async runJob() {
          runCount += 1;
          return { exitCode: 0 };
        },
        async sendText(payload) {
          sentTexts.push(payload);
          return { messageId: `text-${sentTexts.length}` };
        },
        async sendMedia() {
          throw new Error("sendMedia should not be called");
        },
      });

    const first = await runTick();
    assert.equal(first.jobsRun, 1);
    assert.equal(first.outboxDelivered, 0);
    assert.equal(runCount, 0);
    assert.equal(sentTexts.length, 1);
    assert.equal(sentTexts[0].to, "wecom:user:01241");
    assert.equal(sentTexts[0].text, "该开会了");

    const jobs = await listJobs({ config, agentId: "wecom-dm-01241" });
    assert.equal(jobs[0].enabled, false);
    assert.equal(jobs[0].nextRunAt, null);
    assert.equal(jobs[0].lastExitCode, 0);

    const second = await runTick();
    assert.equal(second.jobsRun, 0);
    assert.equal(sentTexts.length, 1);
  });

  it("leaves a due one-time message pending when its delivery channel is not ready", async () => {
    await createJob(
      {
        jobId: "waiting-for-delivery",
        runAt: "2026-05-28T09:00:00+08:00",
        message: "连接恢复后再发送",
        notifyOn: [],
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T08:45:00+08:00"),
      },
    );

    let sendCount = 0;
    const summary = await runSchedulerTick({
      config,
      now: new Date("2026-05-28T09:00:00+08:00"),
      async canRunJob() {
        return false;
      },
      async runJob() {
        throw new Error("runJob should not be called");
      },
      async sendText() {
        sendCount += 1;
        return { messageId: "unexpected" };
      },
      async sendMedia() {
        throw new Error("sendMedia should not be called");
      },
    });

    assert.equal(summary.jobsRun, 0);
    assert.equal(sendCount, 0);
    const [job] = await listJobs({ config, agentId: "wecom-dm-01241" });
    assert.equal(job.enabled, true);
    assert.equal(job.nextRunAt, "2026-05-28T01:00:00.000Z");
    assert.equal(job.lastAttemptAt, undefined);
  });

  it("disables a one-time message job even when delivery fails", async () => {
    await createJob(
      {
        jobId: "failed-reminder",
        runAt: "2026-05-28T09:00:00+08:00",
        message: "发送失败也不能重跑",
        notifyOn: [],
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T08:45:00+08:00"),
      },
    );

    const summary = await runSchedulerTick({
      config,
      now: new Date("2026-05-28T09:00:00+08:00"),
      async runJob() {
        throw new Error("runJob should not be called");
      },
      async sendText() {
        throw new Error("delivery unavailable");
      },
      async sendMedia() {
        throw new Error("sendMedia should not be called");
      },
    });

    assert.equal(summary.jobsRun, 1);
    const jobs = await listJobs({ config, agentId: "wecom-dm-01241" });
    assert.equal(jobs[0].enabled, false);
    assert.equal(jobs[0].nextRunAt, null);
    assert.equal(jobs[0].lastExitCode, 1);
    assert.match(jobs[0].lastError, /delivery unavailable/);
  });

  it("persists a one-time message attempt before sending it", async () => {
    await createJob(
      {
        jobId: "persist-before-message",
        runAt: "2026-05-28T09:00:00+08:00",
        message: "只发送一次",
        notifyOn: [],
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T08:45:00+08:00"),
      },
    );

    let observedBeforeSend;
    const summary = await runSchedulerTick({
      config,
      now: new Date("2026-05-28T09:00:00+08:00"),
      async runJob() {
        throw new Error("runJob should not be called");
      },
      async sendText() {
        [observedBeforeSend] = await listJobs({
          config,
          agentId: "wecom-dm-01241",
        });
        return { messageId: "message-attempt" };
      },
      async sendMedia() {
        throw new Error("sendMedia should not be called");
      },
    });

    assert.equal(summary.jobsRun, 1);
    assert.equal(observedBeforeSend.enabled, false);
    assert.equal(observedBeforeSend.nextRunAt, null);
    assert.equal(observedBeforeSend.lastAttemptAt, "2026-05-28T01:00:00.000Z");
  });

  it("persists a one-time script attempt before starting the runner", async () => {
    await createJob(
      {
        jobId: "persist-before-script",
        runAt: "2026-05-28T09:00:00+08:00",
        script: "#!/bin/sh\ntrue\n",
        notifyOn: [],
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T08:45:00+08:00"),
      },
    );

    let observedBeforeRun;
    const summary = await runSchedulerTick({
      config,
      now: new Date("2026-05-28T09:00:00+08:00"),
      async runJob() {
        [observedBeforeRun] = await listJobs({
          config,
          agentId: "wecom-dm-01241",
        });
        return { exitCode: 0 };
      },
      async sendText() {
        throw new Error("sendText should not be called");
      },
      async sendMedia() {
        throw new Error("sendMedia should not be called");
      },
    });

    assert.equal(summary.jobsRun, 1);
    assert.equal(observedBeforeRun.enabled, false);
    assert.equal(observedBeforeRun.nextRunAt, null);
    assert.equal(observedBeforeRun.lastAttemptAt, "2026-05-28T01:00:00.000Z");
  });

  it("uses an atomic lock so concurrent ticks execute the same job once", async () => {
    await createJob(
      {
        jobId: "locked-report",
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

    let runCount = 0;
    let releaseFirst;
    let markFirstStarted;
    const firstStarted = new Promise((resolve) => {
      markFirstStarted = resolve;
    });
    const firstRelease = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    const runTick = () =>
      runSchedulerTick({
        config,
        now: new Date("2026-05-28T09:00:00+08:00"),
        async runJob() {
          runCount += 1;
          if (runCount === 1) {
            markFirstStarted();
            await firstRelease;
          }
          return { exitCode: 0 };
        },
        async sendText() {
          return { messageId: "unused" };
        },
        async sendMedia() {
          return { messageId: "unused" };
        },
      });

    const firstTick = runTick();
    await firstStarted;
    const secondTick = runTick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseFirst();
    const [first, second] = await Promise.all([firstTick, secondTick]);

    assert.equal(runCount, 1);
    assert.equal(first.jobsRun + second.jobsRun, 1);
  });

  it("reuses an unlocked lock file before running a due job", async () => {
    await createJob(
      {
        jobId: "stale-lock",
        schedule: "0 9 * * *",
        script: "#!/bin/sh\ntrue\n",
        timeoutSec: 60,
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T08:45:00+08:00"),
      },
    );

    const lockPath = path.join(
      tempRoot,
      "scheduler",
      "locks",
      "wecom-dm-01241",
      "stale-lock.lock",
    );
    await mkdir(path.dirname(lockPath), { recursive: true });
    await writeFile(lockPath, "stale\n", "utf8");
    const staleTime = new Date("2026-05-28T08:53:00+08:00");
    await utimes(lockPath, staleTime, staleTime);

    let runCount = 0;
    const summary = await runSchedulerTick({
      config,
      now: new Date("2026-05-28T09:00:00+08:00"),
      async runJob() {
        runCount += 1;
        return { exitCode: 0 };
      },
      async sendText() {
        return { messageId: "unused" };
      },
      async sendMedia() {
        return { messageId: "unused" };
      },
    });

    assert.equal(summary.jobsRun, 1);
    assert.equal(runCount, 1);
    const lockMetadata = JSON.parse(await readFile(lockPath, "utf8"));
    assert.equal(typeof lockMetadata.token, "string");
    assert.equal(typeof lockMetadata.pid, "number");
  });

  it("does not steal a live kernel lock even when its file looks stale", async () => {
    await createJob(
      {
        jobId: "live-old-lock",
        schedule: "0 9 * * *",
        script: "#!/bin/sh\ntrue\n",
        timeoutSec: 60,
      },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T08:45:00+08:00"),
      },
    );

    const lockPath = path.join(
      tempRoot,
      "scheduler",
      "locks",
      "wecom-dm-01241",
      "live-old-lock.lock",
    );
    await mkdir(path.dirname(lockPath), { recursive: true });
    const holder = await holdExternalFlock(lockPath);
    try {
      const staleTime = new Date("2026-05-28T08:00:00+08:00");
      await utimes(lockPath, staleTime, staleTime);

      let runCount = 0;
      const summary = await runSchedulerTick({
        config,
        now: new Date("2026-05-28T09:00:00+08:00"),
        async runJob() {
          runCount += 1;
          return { exitCode: 0 };
        },
        async sendText() {
          return { messageId: "unused" };
        },
        async sendMedia() {
          return { messageId: "unused" };
        },
      });

      assert.equal(summary.jobsRun, 0);
      assert.equal(runCount, 0);
    } finally {
      await releaseExternalFlock(holder);
    }
  });

  it("does not delete a replacement lock path when releasing its own lock", async () => {
    await createJob(
      {
        jobId: "replacement-lock",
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

    const lockPath = path.join(
      tempRoot,
      "scheduler",
      "locks",
      "wecom-dm-01241",
      "replacement-lock.lock",
    );
    const summary = await runSchedulerTick({
      config,
      now: new Date("2026-05-28T09:00:00+08:00"),
      async runJob() {
        await rm(lockPath, { force: true });
        await writeFile(lockPath, "replacement\n", "utf8");
        return { exitCode: 0 };
      },
      async sendText() {
        return { messageId: "unused" };
      },
      async sendMedia() {
        return { messageId: "unused" };
      },
    });

    assert.equal(summary.jobsRun, 1);
    assert.equal(await readFile(lockPath, "utf8"), "replacement\n");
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
    assert.equal(notifications[0].to, "wecom:user:01241");
    assert.match(notifications[0].text, /任务 daily-report 执行失败/);
    assert.match(notifications[0].text, /boom/);
  });
});

describe("scheduler tick helpers", () => {
  it("derives default notify targets from dynamic agent ids", () => {
    assert.equal(
      schedulerTickTesting.resolveDefaultNotifyTargetFromAgentId("wecom-dm-01241"),
      "wecom:user:01241",
    );
    assert.equal(
      schedulerTickTesting.resolveDefaultNotifyTargetFromAgentId("wecom-group-wr12345"),
      "wecom:group:wr12345",
    );
    assert.equal(
      schedulerTickTesting.resolveEffectiveNotifyTarget({
        agentId: "wecom-dm-01241",
        notifyTarget: "wecom:another-user",
      }),
      "wecom:user:01241",
    );
    assert.equal(
      schedulerTickTesting.resolveDefaultNotifyTargetFromAgentId("main"),
      "",
    );
  });
});
