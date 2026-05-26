import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const scriptPath = new URL("../scripts/reconcile-agent-exports.js", import.meta.url);

describe("reconcile-agent-exports script", () => {
  it("patches existing agents and creates scoped exports directories", () => {
    const tmp = mkdtempSync(join(tmpdir(), "wecom-reconcile-"));
    try {
      const stateDir = join(tmp, "state");
      const exportsRoot = join(tmp, "exports-root");
      const configPath = join(tmp, "openclaw.json");
      writeFileSync(
        configPath,
        `${JSON.stringify(
          {
            channels: { wecom: { workspaceExportsRoot: exportsRoot } },
            agents: {
              list: [
                { id: "main", heartbeat: {} },
                { id: "wecom-dm-cli", heartbeat: {} },
              ],
            },
          },
          null,
          2,
        )}
`,
      );

      const output = execFileSync(process.execPath, [scriptPath.pathname, "--config", configPath], {
        env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
        encoding: "utf8",
      });

      const cfg = JSON.parse(readFileSync(configPath, "utf8"));
      const exportsDir = join(exportsRoot, "wecom-dm-cli");
      const importsDir = "/data/openclaw/workspaces/wecom-dm-cli/imports";
      assert.match(output, /Reconciled agents: wecom-dm-cli/);
      assert.match(output, /Updated sandbox defaults for dynamic-agent isolation\./);
      assert.equal(existsSync(exportsDir), true);
      assert.equal(existsSync(importsDir), true);
      assert.equal((statSync(exportsDir).mode & 0o777), 0o700);
      assert.equal((statSync(importsDir).mode & 0o777), 0o700);
      assert.deepEqual(cfg.agents.list[1].sandbox.docker.binds, [
        `${exportsDir}:/workspace/exports:rw`,
        `${importsDir}:/workspace/imports:rw`,
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
