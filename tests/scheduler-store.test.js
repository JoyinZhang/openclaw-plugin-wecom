import assert from "node:assert/strict";
import { chmod, chown, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  createJob,
  deleteJob,
  listJobs,
  saveJob,
  schedulerStoreTesting,
  setJobEnabled,
} from "../wecom/scheduler-store.js";
import { acquireFileLock, releaseFileLock } from "../wecom/scheduler-lock.js";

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

/** 返回测试任务对应的真实锁路径，保持与生产 Agent/job 目录边界一致。 */
function resolveTestLockPath(rootDir, jobId) {
  return path.join(
    rootDir,
    "scheduler",
    "locks",
    "wecom-dm-01241",
    `${jobId}.lock`,
  );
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
        notifyTarget: "wecom:another-user",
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

  it("keeps job JSON readable while replacing state", async () => {
    // 创建一个可重复保存的真实任务记录。
    const created = await createJob(
      { jobId: "atomic-state", schedule: "0 9 * * *", message: "atomic" },
      {
        agentId: "wecom-dm-01241",
        accountId: "default",
        config,
        now: new Date("2026-05-28T01:45:00+08:00"),
      },
    );
    // 直接读取任务文件，模拟未持有任务锁的 list/get 读者。
    const jobFilePath = path.join(
      tempRoot,
      "scheduler",
      "jobs",
      "wecom-dm-01241",
      "atomic-state.json",
    );
    // 大字段放大 truncate 与写完之间的窗口，使旧实现稳定暴露半写 JSON。
    const largeError = "x".repeat(8 * 1024 * 1024);
    // 收集读者看到的解析错误。
    const parseErrors = [];
    // 控制并发读循环生命周期。
    let keepReading = true;
    // 并发读者持续验证每个可见版本都是完整 JSON。
    const readerPromise = (async () => {
      while (keepReading) {
        try {
          JSON.parse(await readFile(jobFilePath, "utf8"));
        } catch (error) {
          parseErrors.push(error);
          break;
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();

    for (let index = 0; index < 12; index += 1) {
      await saveJob({ ...created, lastError: `${index}:${largeError}` }, { config });
    }
    keepReading = false;
    await readerPromise;

    assert.deepEqual(parseErrors, []);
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
    // jobs 父目录只允许 sandbox 穿越，不允许列举或替换兄弟任务。
    const jobsDirectoryStat = await stat(path.dirname(path.dirname(scriptPath)));
    assert.equal(created.kind, "script");
    assert.equal(created.entry, "/workspace/exports/jobs/once-report/run.sh");
    assert.equal(created.runAt, new Date(runAt).toISOString());
    assert.equal(created.nextRunAt, new Date(runAt).toISOString());
    assert.deepEqual(created.notifyOn, []);
    assert.equal(await readFile(scriptPath, "utf8"), script);
    assert.equal(scriptStat.mode & 0o777, 0o700);
    assert.equal(jobsDirectoryStat.mode & 0o777, 0o711);
    if (typeof process.getuid === "function") {
      assert.equal(scriptStat.uid, process.getuid());
      assert.equal(scriptStat.gid, process.getgid());
    }
  });

  it("preserves Agent exports metadata across concurrent script jobs", {
    skip: typeof process.getuid !== "function" || process.getuid() !== 0,
  }, async () => {
    // 使用与生产 sandbox 相同的非 root 属主，暴露共享父目录的恢复竞态。
    const sandboxUid = 1000;
    // sandbox 主组与 UID 保持一致。
    const sandboxGid = 1000;
    config.channels.wecom.sandboxUid = sandboxUid;
    config.channels.wecom.sandboxGid = sandboxGid;

    // 共享 exports 目录在任务创建前属于 sandbox，且保留自定义遍历权限。
    const exportsDirectory = path.join(tempRoot, "exports", "wecom-dm-01241");
    await mkdir(exportsDirectory, { recursive: true });
    await chown(exportsDirectory, sandboxUid, sandboxGid);
    await chmod(exportsDirectory, 0o750);

    // 多个不同 jobId 绕过单任务锁并同时进入共享目录元数据切换流程。
    const creations = Array.from({ length: 16 }, (_, index) =>
      createJob(
        {
          jobId: `concurrent-${index}`,
          runAt: "2026-08-01T10:00:00+08:00",
          script: "#!/bin/sh\ntrue\n",
          notifyOn: [],
        },
        {
          agentId: "wecom-dm-01241",
          accountId: "default",
          config,
          now: new Date("2026-08-01T09:00:00+08:00"),
        },
      ),
    );
    await Promise.all(creations);

    // 并发流程结束后必须恢复最初的 sandbox 属主和权限。
    const exportsStat = await stat(exportsDirectory);
    assert.equal(exportsStat.uid, sandboxUid);
    assert.equal(exportsStat.gid, sandboxGid);
    assert.equal(exportsStat.mode & 0o777, 0o750);
  });

  it("restores exports permissions when temporary gateway ownership fails", async () => {
    const exportsDirectory = path.join(tempRoot, "exports", "wecom-dm-01241");
    await mkdir(exportsDirectory, { recursive: true });
    await chmod(exportsDirectory, 0o750);

    // 临时非法 UID 让真实 FileHandle.chown 在 chmod(000) 后失败，复现部分改权异常。
    const originalGetuid = process.getuid;
    process.getuid = () => 2 ** 40;
    try {
      await assert.rejects(
        createJob(
          {
            jobId: "ownership-failure",
            runAt: "2026-08-01T10:00:00+08:00",
            script: "#!/bin/sh\ntrue\n",
          },
          {
            agentId: "wecom-dm-01241",
            config,
            now: new Date("2026-08-01T09:00:00+08:00"),
          },
        ),
      );
    } finally {
      process.getuid = originalGetuid;
    }

    const exportsStat = await stat(exportsDirectory);
    assert.equal(exportsStat.mode & 0o777, 0o750);
  });

  it("rejects a symlinked job directory without writing outside exports", async () => {
    // 攻击目标位于 Agent exports 之外，内容不得被宿主任务创建流程写入。
    const outsideDirectory = path.join(tempRoot, "outside-directory");
    const jobsDirectory = path.join(
      tempRoot,
      "exports",
      "wecom-dm-01241",
      "jobs",
    );
    await mkdir(outsideDirectory, { recursive: true });
    await mkdir(jobsDirectory, { recursive: true });
    await symlink(outsideDirectory, path.join(jobsDirectory, "linked-job"), "dir");

    await assert.rejects(
      createJob(
        {
          jobId: "linked-job",
          runAt: "2026-08-01T10:00:00+08:00",
          script: "#!/bin/sh\ntrue\n",
        },
        {
          agentId: "wecom-dm-01241",
          config,
          now: new Date("2026-08-01T09:00:00+08:00"),
        },
      ),
      /symbolic link/,
    );
    await assert.rejects(
      readFile(path.join(outsideDirectory, "run.sh"), "utf8"),
      /ENOENT/,
    );
  });

  it("rejects a symlinked jobs directory without writing outside exports", async () => {
    // jobs 目录本身也可能由 Agent 预置为链接，宿主流程不得继续向其中创建任务。
    const outsideDirectory = path.join(tempRoot, "outside-jobs");
    const agentExportsDirectory = path.join(
      tempRoot,
      "exports",
      "wecom-dm-01241",
    );
    await mkdir(outsideDirectory, { recursive: true });
    await mkdir(agentExportsDirectory, { recursive: true });
    await symlink(outsideDirectory, path.join(agentExportsDirectory, "jobs"), "dir");

    await assert.rejects(
      createJob(
        {
          jobId: "linked-jobs-root",
          runAt: "2026-08-01T10:00:00+08:00",
          script: "#!/bin/sh\ntrue\n",
        },
        {
          agentId: "wecom-dm-01241",
          config,
          now: new Date("2026-08-01T09:00:00+08:00"),
        },
      ),
      /symbolic link/,
    );
    await assert.rejects(
      readFile(path.join(outsideDirectory, "linked-jobs-root", "run.sh"), "utf8"),
      /ENOENT/,
    );
  });

  it("rejects a symlinked script without overwriting its target", async () => {
    // 模拟 Agent 在宿主写入前预置 run.sh 链接。
    const outsideFile = path.join(tempRoot, "outside-secret.txt");
    const jobDirectory = path.join(
      tempRoot,
      "exports",
      "wecom-dm-01241",
      "jobs",
      "linked-script",
    );
    await writeFile(outsideFile, "keep-me\n", "utf8");
    await mkdir(jobDirectory, { recursive: true });
    await symlink(outsideFile, path.join(jobDirectory, "run.sh"));

    await assert.rejects(
      createJob(
        {
          jobId: "linked-script",
          runAt: "2026-08-01T10:00:00+08:00",
          script: "#!/bin/sh\ntrue\n",
        },
        {
          agentId: "wecom-dm-01241",
          config,
          now: new Date("2026-08-01T09:00:00+08:00"),
        },
      ),
      /symbolic link/,
    );
    assert.equal(await readFile(outsideFile, "utf8"), "keep-me\n");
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

  it("rejects creation while the same job is running", async () => {
    const lock = await acquireFileLock(resolveTestLockPath(tempRoot, "busy-create"));
    try {
      await assert.rejects(
        createJob(
          { jobId: "busy-create", schedule: "0 9 * * *", message: "提醒" },
          {
            agentId: "wecom-dm-01241",
            config,
            now: new Date("2026-08-01T09:00:00+08:00"),
          },
        ),
        /job busy-create is busy/,
      );
    } finally {
      await releaseFileLock(lock);
    }
  });

  it("rejects enable changes while the same job is running", async () => {
    await createJob(
      { jobId: "busy-enable", schedule: "0 9 * * *", message: "提醒" },
      {
        agentId: "wecom-dm-01241",
        config,
        now: new Date("2026-08-01T08:00:00+08:00"),
      },
    );
    const lock = await acquireFileLock(resolveTestLockPath(tempRoot, "busy-enable"));
    try {
      await assert.rejects(
        setJobEnabled({
          config,
          agentId: "wecom-dm-01241",
          jobId: "busy-enable",
          enabled: false,
        }),
        /job busy-enable is busy/,
      );
    } finally {
      await releaseFileLock(lock);
    }
  });

  it("rejects deletion while the same job is running", async () => {
    await createJob(
      { jobId: "busy-delete", schedule: "0 9 * * *", message: "提醒" },
      {
        agentId: "wecom-dm-01241",
        config,
        now: new Date("2026-08-01T08:00:00+08:00"),
      },
    );
    const lock = await acquireFileLock(resolveTestLockPath(tempRoot, "busy-delete"));
    try {
      await assert.rejects(
        deleteJob({ config, agentId: "wecom-dm-01241", jobId: "busy-delete" }),
        /job busy-delete is busy/,
      );
    } finally {
      await releaseFileLock(lock);
    }
  });

  it("rejects enabling a one-time job that already has an attempt", async () => {
    const created = await createJob(
      {
        jobId: "attempted-once",
        runAt: "2026-08-01T10:00:00+08:00",
        message: "提醒",
      },
      {
        agentId: "wecom-dm-01241",
        config,
        now: new Date("2026-08-01T09:00:00+08:00"),
      },
    );
    await saveJob(
      {
        ...created,
        enabled: false,
        lastAttemptAt: "2026-08-01T02:00:00.000Z",
        lastRunAt: "2026-08-01T02:00:00.000Z",
        nextRunAt: null,
      },
      { config },
    );

    await assert.rejects(
      setJobEnabled({
        config,
        agentId: "wecom-dm-01241",
        jobId: "attempted-once",
        enabled: true,
      }),
      /one-time job attempted-once has already been attempted/,
    );
  });

  it("recomputes a recurring job next run when enabling it", async () => {
    await createJob(
      {
        jobId: "resume-recurring",
        schedule: "0 9 * * *",
        message: "提醒",
      },
      {
        agentId: "wecom-dm-01241",
        config,
        now: new Date("2026-05-28T08:00:00+08:00"),
      },
    );
    await setJobEnabled({
      config,
      agentId: "wecom-dm-01241",
      jobId: "resume-recurring",
      enabled: false,
      now: new Date("2026-05-28T08:30:00+08:00"),
    });

    const enabled = await setJobEnabled({
      config,
      agentId: "wecom-dm-01241",
      jobId: "resume-recurring",
      enabled: true,
      now: new Date("2026-05-29T10:00:00+08:00"),
    });

    assert.equal(enabled.enabled, true);
    assert.equal(enabled.nextRunAt, new Date("2026-05-30T09:00:00+08:00").toISOString());
  });

  it("deletes script and outbox artifacts with the job record", async () => {
    await createJob(
      {
        jobId: "delete-artifacts",
        schedule: "0 9 * * *",
        script: "#!/bin/sh\ntrue\n",
      },
      {
        agentId: "wecom-dm-01241",
        config,
        now: new Date("2026-08-01T08:00:00+08:00"),
      },
    );
    const scriptDirectory = path.join(
      tempRoot,
      "exports",
      "wecom-dm-01241",
      "jobs",
      "delete-artifacts",
    );
    const outboxDirectory = path.join(
      tempRoot,
      "exports",
      "wecom-dm-01241",
      "outbox",
      "delete-artifacts",
    );
    await mkdir(outboxDirectory, { recursive: true });
    await writeFile(path.join(outboxDirectory, "001.json"), "{}\n", "utf8");

    await deleteJob({
      config,
      agentId: "wecom-dm-01241",
      jobId: "delete-artifacts",
    });

    assert.deepEqual(await listJobs({ config, agentId: "wecom-dm-01241" }), []);
    await assert.rejects(stat(scriptDirectory), /ENOENT/);
    await assert.rejects(stat(outboxDirectory), /ENOENT/);
  });

  it("rejects deletion through a symlinked artifact directory", async () => {
    await createJob(
      {
        jobId: "linked-delete",
        schedule: "0 9 * * *",
        message: "提醒",
      },
      {
        agentId: "wecom-dm-01241",
        config,
        now: new Date("2026-08-01T08:00:00+08:00"),
      },
    );
    const outsideDirectory = path.join(tempRoot, "outside-delete");
    const jobsDirectory = path.join(
      tempRoot,
      "exports",
      "wecom-dm-01241",
      "jobs",
    );
    await mkdir(outsideDirectory, { recursive: true });
    await writeFile(path.join(outsideDirectory, "keep.txt"), "keep\n", "utf8");
    await mkdir(jobsDirectory, { recursive: true });
    await symlink(outsideDirectory, path.join(jobsDirectory, "linked-delete"), "dir");

    await assert.rejects(
      deleteJob({
        config,
        agentId: "wecom-dm-01241",
        jobId: "linked-delete",
      }),
      /symbolic link/,
    );

    assert.equal(await readFile(path.join(outsideDirectory, "keep.txt"), "utf8"), "keep\n");
    const jobs = await listJobs({ config, agentId: "wecom-dm-01241" });
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].jobId, "linked-delete");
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
