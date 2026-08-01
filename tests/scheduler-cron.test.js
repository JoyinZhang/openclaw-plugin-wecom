import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import {
  buildSchedulerCronLine,
  installManagedSchedulerCron,
  schedulerCronTesting,
  upsertManagedCronBlock,
} from "../wecom/scheduler-cron.js";

// 用于执行真实 CLI 进程，验证 dry-run 的读写边界。
const execFileAsync = promisify(execFile);

describe("scheduler cron helpers", () => {
  it("builds a managed cron line for the host tick script", () => {
    const line = buildSchedulerCronLine({
      schedule: "*/2 * * * *",
      repoDir: "/data/hyk-openclaw/openclaw-plugin-wecom",
      nodeBin: "/usr/bin/node",
      configPath: "/root/.openclaw/openclaw.json",
      logPath: "/data/openclaw/scheduler/wecom-scheduler.log",
    });

    assert.match(line, /^\*\/2 \* \* \* \* /);
    assert.match(line, /OPENCLAW_CONFIG='\/root\/.openclaw\/openclaw.json'/);
    assert.match(line, /cd '\/data\/hyk-openclaw\/openclaw-plugin-wecom'/);
    assert.match(
      line,
      /cd '\/data\/hyk-openclaw\/openclaw-plugin-wecom' && OPENCLAW_CONFIG='\/root\/.openclaw\/openclaw.json' '\/usr\/bin\/node'/,
    );
    assert.match(line, /'\/usr\/bin\/node' '\/data\/hyk-openclaw\/openclaw-plugin-wecom\/scripts\/wecom-scheduler-tick\.js'/);
    assert.match(line, />> '\/data\/openclaw\/scheduler\/wecom-scheduler\.log' 2>&1$/);
  });

  it("upserts the managed cron block without disturbing other jobs", () => {
    const existing = [
      "MAILTO=ops@example.com",
      "0 6 * * * /usr/local/bin/backup",
      "# BEGIN OPENCLAW_WECOM_SCHEDULER",
      "* * * * * old-line",
      "# END OPENCLAW_WECOM_SCHEDULER",
    ].join("\n");

    const next = upsertManagedCronBlock(existing, "* * * * * new-line");
    assert.match(next, /MAILTO=ops@example.com/);
    assert.match(next, /0 6 \* \* \* \/usr\/local\/bin\/backup/);
    assert.match(next, /# BEGIN OPENCLAW_WECOM_SCHEDULER\n\* \* \* \* \* new-line\n# END OPENCLAW_WECOM_SCHEDULER/);
    assert.doesNotMatch(next, /old-line/);
  });

  it("installs the managed cron block through pluggable readers and writers", async () => {
    let written = "";
    const result = await installManagedSchedulerCron({
      schedule: "*/5 * * * *",
      repoDir: "/data/hyk-openclaw/openclaw-plugin-wecom",
      nodeBin: "/usr/bin/node",
      configPath: "/root/.openclaw/openclaw.json",
      logPath: "/data/openclaw/scheduler/wecom-scheduler.log",
      async readCrontab() {
        return "MAILTO=ops@example.com\n0 6 * * * /usr/local/bin/backup\n";
      },
      async writeCrontab(next) {
        written = next;
      },
    });

    assert.equal(result.changed, true);
    assert.equal(result.updatedCrontab, written);
    assert.match(result.cronLine, /^\*\/5 \* \* \* \* /);
    assert.match(written, /MAILTO=ops@example.com/);
    assert.match(written, /# BEGIN OPENCLAW_WECOM_SCHEDULER/);
  });

  it("quotes single quotes safely for shell fragments", () => {
    assert.equal(
      schedulerCronTesting.shellQuoteSingle("/tmp/it's"),
      "'/tmp/it'\"'\"'s'",
    );
  });

  it("dry-run previews the existing crontab without writing it", async () => {
    // 隔离 fake crontab、写入标记和测试产物。
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "scheduler-cron-cli-"));
    // 将 fake crontab 放在 PATH 最前面，避免读取或修改测试机真实 crontab。
    const fakeBinDir = path.join(tempDir, "bin");
    // fake crontab 可执行文件路径。
    const fakeCrontabPath = path.join(fakeBinDir, "crontab");
    // 非 dry-run 写入时由 fake crontab 创建的检测标记。
    const writeMarkerPath = path.join(tempDir, "write-attempted");
    // 代表安装前已经存在且必须保留的其他定时任务。
    const existingCrontab = "0 6 * * * /usr/local/bin/backup";
    // fake crontab：-l 返回现有任务，其他调用记录写入尝试。
    const fakeCrontabScript = [
      "#!/bin/sh",
      "if [ \"$1\" = \"-l\" ]; then",
      "  printf '%s\\n' \"$TEST_EXISTING_CRONTAB\"",
      "  exit 0",
      "fi",
      ": > \"$CRON_WRITE_MARKER\"",
    ].join("\n");

    await mkdir(fakeBinDir);
    await writeFile(fakeCrontabPath, fakeCrontabScript, "utf8");
    await chmod(fakeCrontabPath, 0o755);

    try {
      // 执行真实安装 CLI，覆盖参数解析和默认 crontab 读取路径。
      const { stdout } = await execFileAsync(
        process.execPath,
        [path.resolve("scripts/install-wecom-scheduler-cron.js"), "--dry-run", "--repo-dir", "/data/hyk-openclaw/openclaw-plugin-wecom"],
        {
          env: {
            ...process.env,
            PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
            TEST_EXISTING_CRONTAB: existingCrontab,
            CRON_WRITE_MARKER: writeMarkerPath,
          },
        },
      );
      // CLI 返回的结构化预览结果。
      const result = JSON.parse(stdout);

      assert.equal(result.currentCrontab, `${existingCrontab}\n`);
      assert.match(result.updatedCrontab, /0 6 \* \* \* \/usr\/local\/bin\/backup/);
      assert.match(result.updatedCrontab, /# BEGIN OPENCLAW_WECOM_SCHEDULER/);
      await assert.rejects(access(writeMarkerPath), { code: "ENOENT" });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
