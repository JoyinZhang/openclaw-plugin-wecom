import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildSchedulerCronLine,
  installManagedSchedulerCron,
  schedulerCronTesting,
  upsertManagedCronBlock,
} from "../wecom/scheduler-cron.js";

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
});
