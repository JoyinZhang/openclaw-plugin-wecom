import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as workspaceTemplate from "../wecom/workspace-template.js";
import {
  upsertAgentIdOnlyEntry,
  ensureAgentExportsSandboxBind,
  ensureAgentImportsSandboxBind,
  ensureWeComMcpToolAllowlist,
  reconcileAgentExportsSandboxBinds,
  resolveAgentExportsDirLocal,
  resolveAgentImportsDirLocal,
  seedAgentWorkspace,
  clearTemplateMtimeCache,
  resolveAgentWorkspaceDirLocal,
} from "../wecom/workspace-template.js";

describe("upsertAgentIdOnlyEntry", () => {
  it("does not add heartbeat config when creating a dynamic agent entry", () => {
    const cfg = { agents: { list: [{ id: "main" }] } };
    const changed = upsertAgentIdOnlyEntry(cfg, "wecom-dm-lirui");

    assert.equal(changed, true);
    assert.deepEqual(cfg.agents.list, [
      { id: "main" },
      { id: "wecom-dm-lirui" },
    ]);
  });

  it("preserves the implicit main heartbeat when creating agents.list", () => {
    const cfg = {};
    const changed = upsertAgentIdOnlyEntry(cfg, "wecom-dm-lirui");

    assert.equal(changed, true);
    assert.deepEqual(cfg.agents.list, [
      { id: "main" },
      { id: "wecom-dm-lirui" },
    ]);
  });

  it("reconciles only empty heartbeat entries", () => {
    const cfg = {
      agents: {
        list: [
          { id: "main", heartbeat: {} },
          { id: "wecom-dm-empty", heartbeat: {} },
          { id: "wecom-dm-custom", heartbeat: { every: "5m" } },
        ],
      },
    };

    assert.equal(typeof workspaceTemplate.reconcileAgentHeartbeatConfig, "function");
    const result = workspaceTemplate.reconcileAgentHeartbeatConfig(cfg);

    assert.deepEqual(result, {
      changed: true,
      mainChanged: false,
      updatedAgentIds: ["wecom-dm-empty"],
    });
    assert.deepEqual(cfg.agents.list, [
      { id: "main", heartbeat: {} },
      { id: "wecom-dm-empty" },
      { id: "wecom-dm-custom", heartbeat: { every: "5m" } },
    ]);
  });

  it("does not overwrite existing entries", () => {
    const cfg = {
      agents: {
        list: [{ id: "main" }, { id: "wecom-dm-lirui", heartbeat: { every: "5m" } }],
      },
    };
    const changed = upsertAgentIdOnlyEntry(cfg, "wecom-dm-lirui");

    assert.equal(changed, false);
    assert.deepEqual(cfg.agents.list, [
      { id: "main" },
      { id: "wecom-dm-lirui", heartbeat: { every: "5m" } },
    ]);
  });

  it("inherits model/subagents/tools from base agent for new entries", () => {
    const cfg = {
      agents: {
        list: [
          {
            id: "main",
            model: "claude-sonnet-4-20250514",
            subagents: { allow: ["researcher"] },
            tools: { allow: ["web-search"] },
          },
        ],
      },
    };
    const changed = upsertAgentIdOnlyEntry(cfg, "wecom-dm-user1", "main");

    assert.equal(changed, true);
    const newEntry = cfg.agents.list.find((e) => e.id === "wecom-dm-user1");
    assert.equal(newEntry.model, "claude-sonnet-4-20250514");
    assert.deepEqual(newEntry.subagents, { allow: ["researcher"] });
    assert.deepEqual(newEntry.tools, { allow: ["web-search"] });
  });

  it("backfills missing properties on existing empty entries", () => {
    const cfg = {
      agents: {
        list: [
          {
            id: "main",
            model: "claude-sonnet-4-20250514",
            subagents: { allow: ["researcher"] },
            tools: { allow: ["web-search"] },
          },
          { id: "wecom-dm-user2", heartbeat: {} },
        ],
      },
    };
    const changed = upsertAgentIdOnlyEntry(cfg, "wecom-dm-user2", "main");

    assert.equal(changed, true);
    const entry = cfg.agents.list.find((e) => e.id === "wecom-dm-user2");
    assert.equal(entry.model, "claude-sonnet-4-20250514");
    assert.deepEqual(entry.subagents, { allow: ["researcher"] });
    assert.deepEqual(entry.tools, { allow: ["web-search"] });
  });

  it("preserves user customizations when backfilling existing entries", () => {
    const cfg = {
      agents: {
        list: [
          {
            id: "main",
            model: "claude-sonnet-4-20250514",
            subagents: { allow: ["researcher"] },
            tools: { allow: ["web-search"] },
          },
          { id: "wecom-dm-user3", heartbeat: {}, model: "claude-haiku-4-20250506" },
        ],
      },
    };
    const changed = upsertAgentIdOnlyEntry(cfg, "wecom-dm-user3", "main");

    assert.equal(changed, true);
    const entry = cfg.agents.list.find((e) => e.id === "wecom-dm-user3");
    // User's custom model preserved
    assert.equal(entry.model, "claude-haiku-4-20250506");
    // Missing properties backfilled from base
    assert.deepEqual(entry.subagents, { allow: ["researcher"] });
    assert.deepEqual(entry.tools, { allow: ["web-search"] });
  });

  it("returns false for fully populated existing entry", () => {
    const cfg = {
      agents: {
        list: [
          {
            id: "main",
            model: "claude-sonnet-4-20250514",
            subagents: { allow: ["researcher"] },
            tools: { allow: ["web-search"] },
          },
          {
            id: "wecom-dm-user4",
            heartbeat: {},
            model: "claude-haiku-4-20250506",
            subagents: { allow: [] },
            tools: { deny: ["dangerous"] },
          },
        ],
      },
    };
    const changed = upsertAgentIdOnlyEntry(cfg, "wecom-dm-user4", "main");

    assert.equal(changed, false);
    const entry = cfg.agents.list.find((e) => e.id === "wecom-dm-user4");
    // All original values preserved
    assert.equal(entry.model, "claude-haiku-4-20250506");
    assert.deepEqual(entry.subagents, { allow: [] });
    assert.deepEqual(entry.tools, { deny: ["dangerous"] });
  });
});

describe("wecom mcp agent tool allowlist", () => {
  it("adds WeCom tools to host and sandbox allowlists for dynamic agents", () => {
    const cfg = {
      agents: {
        list: [
          { id: "main", tools: { alsoAllow: [] } },
          {
            id: "wecom-dm-user1",
            tools: {
              allow: ["web-search"],
              sandbox: { tools: { allow: ["read"] } },
            },
          },
        ],
      },
    };

    const changed = ensureWeComMcpToolAllowlist(cfg, "wecom-dm-user1");

    assert.equal(changed, true);
    const entry = cfg.agents.list[1];
    assert.deepEqual(entry.tools.allow, ["web-search"]);
    assert.deepEqual(entry.tools.alsoAllow, ["wecom_mcp", "schedule_job"]);
    assert.deepEqual(entry.tools.sandbox.tools.allow, ["read"]);
    assert.deepEqual(entry.tools.sandbox.tools.alsoAllow, ["wecom_mcp", "schedule_job"]);
    assert.deepEqual(entry.tools.sandbox.tools.deny, []);
  });

  it("preserves inherited global sandbox deny rules", () => {
    const cfg = {
      tools: {
        sandbox: { tools: { deny: ["exec"] } },
      },
      agents: {
        list: [
          { id: "wecom-dm-user2", tools: { sandbox: { tools: {} } } },
        ],
      },
    };

    const changed = ensureWeComMcpToolAllowlist(cfg, "wecom-dm-user2");

    assert.equal(changed, true);
    const sandboxTools = cfg.agents.list[0].tools.sandbox.tools;
    assert.equal(sandboxTools.deny, undefined);
    assert.deepEqual(cfg.tools.sandbox.tools.deny, ["exec"]);
  });

  it("preserves explicit agent sandbox deny rules", () => {
    const cfg = {
      agents: {
        list: [
          {
            id: "wecom-dm-user3",
            tools: { sandbox: { tools: { deny: ["exec"] } } },
          },
        ],
      },
    };

    const changed = ensureWeComMcpToolAllowlist(cfg, "wecom-dm-user3");

    assert.equal(changed, true);
    assert.deepEqual(cfg.agents.list[0].tools.sandbox.tools.deny, ["exec"]);
  });

  it("skips main and non-wecom agents", () => {
    const cfg = {
      agents: {
        list: [
          { id: "main", tools: {} },
          { id: "worker", tools: {} },
        ],
      },
    };

    assert.equal(ensureWeComMcpToolAllowlist(cfg, "main"), false);
    assert.equal(ensureWeComMcpToolAllowlist(cfg, "worker"), false);
    assert.deepEqual(cfg.agents.list, [
      { id: "main", tools: {} },
      { id: "worker", tools: {} },
    ]);
  });
});

describe("agent exports sandbox bind", () => {
  let originalStateDir;
  let originalSandboxUid;
  let originalSandboxGid;
  let stateDir;

  beforeEach(() => {
    originalStateDir = process.env.OPENCLAW_STATE_DIR;
    originalSandboxUid = process.env.WECOM_SANDBOX_UID;
    originalSandboxGid = process.env.WECOM_SANDBOX_GID;
    stateDir = mkdtempSync(join(tmpdir(), "exports-state-"));
    process.env.OPENCLAW_STATE_DIR = stateDir;
    process.env.WECOM_SANDBOX_UID = typeof process.getuid === "function" ? String(process.getuid()) : "1000";
    process.env.WECOM_SANDBOX_GID = typeof process.getgid === "function" ? String(process.getgid()) : "1000";
  });

  afterEach(() => {
    if (originalStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = originalStateDir;
    }
    if (originalSandboxUid === undefined) {
      delete process.env.WECOM_SANDBOX_UID;
    } else {
      process.env.WECOM_SANDBOX_UID = originalSandboxUid;
    }
    if (originalSandboxGid === undefined) {
      delete process.env.WECOM_SANDBOX_GID;
    } else {
      process.env.WECOM_SANDBOX_GID = originalSandboxGid;
    }
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("defaults exports host paths to /data/openclaw/exports instead of root state", () => {
    const cfg = { agents: { list: [{ id: "main" }, { id: "wecom-dm-safe", heartbeat: {} }] } };

    const exportsDir = resolveAgentExportsDirLocal("wecom-dm-safe", cfg);

    assert.equal(exportsDir, "/data/openclaw/exports/wecom-dm-safe");
  });

  it("adds a scoped /workspace/exports rw bind and creates the host exports dir", () => {
    const exportsRoot = join(stateDir, "exports-root");
    const cfg = {
      channels: { wecom: { workspaceExportsRoot: exportsRoot } },
      agents: { list: [{ id: "main" }, { id: "wecom-dm-user1", heartbeat: {} }] },
    };

    const changed = ensureAgentExportsSandboxBind(cfg, "wecom-dm-user1");

    const exportsDir = join(exportsRoot, "wecom-dm-user1");
    assert.equal(changed, true);
    const importsDir = join(stateDir, "workspace-wecom-dm-user1", "imports");
    assert.equal(existsSync(exportsDir), true);
    assert.deepEqual(cfg.agents.list[1].sandbox.docker.binds, [`${exportsDir}:/workspace/exports:rw`]);
    const importsChanged = ensureAgentImportsSandboxBind(cfg, "wecom-dm-user1");
    assert.equal(importsChanged, true);
    assert.equal(resolveAgentImportsDirLocal("wecom-dm-user1", cfg), importsDir);
    assert.equal(existsSync(importsDir), true);
    assert.deepEqual(cfg.agents.list[1].sandbox.docker.binds, [
      `${exportsDir}:/workspace/exports:rw`,
      `${importsDir}:/workspace/imports:rw`,
    ]);
    const exportsStat = statSync(exportsDir);
    assert.equal((exportsStat.mode & 0o777), 0o700);
    if (typeof process.getuid === "function") {
      assert.equal(exportsStat.uid, process.getuid());
    }
    if (typeof process.getgid === "function") {
      assert.equal(exportsStat.gid, process.getgid());
    }
  });

  it("uses channels.wecom.workspaceExportsRoot when building the exports bind", () => {
    const exportsRoot = join(stateDir, "configured-exports");
    const cfg = {
      channels: { wecom: { workspaceExportsRoot: exportsRoot } },
      agents: {
        defaults: { workspace: join(stateDir, "configured-workspaces") },
        list: [{ id: "main" }, { id: "wecom-dm-user2", heartbeat: {} }],
      },
    };

    const changed = ensureAgentExportsSandboxBind(cfg, "wecom-dm-user2");

    const exportsDir = join(exportsRoot, "wecom-dm-user2");
    assert.equal(changed, true);
    assert.equal(existsSync(exportsDir), true);
    assert.deepEqual(cfg.agents.list[1].sandbox.docker.binds, [`${exportsDir}:/workspace/exports:rw`]);
  });

  it("preserves existing binds and does not duplicate the exports bind", () => {
    const exportsRoot = join(stateDir, "exports-root");
    const exportsDir = join(exportsRoot, "wecom-dm-user3");
    const cfg = {
      channels: { wecom: { workspaceExportsRoot: exportsRoot } },
      agents: {
        list: [
          { id: "main" },
          {
            id: "wecom-dm-user3",
            heartbeat: {},
            sandbox: { docker: { binds: ["/data/shared:/data/shared:ro", `${exportsDir}:/workspace/exports:rw`] } },
          },
        ],
      },
    };

    const changed = ensureAgentExportsSandboxBind(cfg, "wecom-dm-user3");

    assert.equal(changed, false);
    assert.deepEqual(cfg.agents.list[1].sandbox.docker.binds, [
      "/data/shared:/data/shared:ro",
      `${exportsDir}:/workspace/exports:rw`,
    ]);
  });

  it("replaces a legacy state workspace exports bind with the controlled export root", () => {
    const exportsRoot = join(stateDir, "exports-root");
    const legacyDir = join(stateDir, "workspace-wecom-dm-legacy", "exports");
    const cfg = {
      channels: { wecom: { workspaceExportsRoot: exportsRoot } },
      agents: {
        list: [
          { id: "main" },
          {
            id: "wecom-dm-legacy",
            heartbeat: {},
            sandbox: { docker: { binds: [`${legacyDir}:/workspace/exports:rw`] } },
          },
        ],
      },
    };

    const changed = ensureAgentExportsSandboxBind(cfg, "wecom-dm-legacy");

    const exportsDir = join(exportsRoot, "wecom-dm-legacy");
    assert.equal(changed, true);
    assert.equal(existsSync(exportsDir), true);
    assert.deepEqual(cfg.agents.list[1].sandbox.docker.binds, [`${exportsDir}:/workspace/exports:rw`]);
  });

  it("reconciles sandbox defaults to use rw workspaces and shared skills extraDirs", () => {
    const exportsRoot = join(stateDir, "exports-root");
    const cfg = {
      channels: { wecom: { workspaceExportsRoot: exportsRoot } },
      agents: {
        defaults: {
          sandbox: {
            workspaceAccess: "none",
            docker: {
              binds: [
                "/data/openclaw/media/inbound:/media/inbound:ro",
                "/data/openclaw/skills:/workspace/skills:ro",
              ],
            },
          },
        },
        list: [{ id: "main", heartbeat: {} }, { id: "wecom-dm-a", heartbeat: {} }],
      },
    };

    const result = reconcileAgentExportsSandboxBinds(cfg);

    assert.equal(result.changed, true);
    assert.equal(result.defaultsChanged, true);
    assert.equal(cfg.agents.defaults.sandbox.workspaceAccess, "rw");
    assert.deepEqual(cfg.skills.load.extraDirs, ["/data/openclaw/skills"]);
    assert.deepEqual(cfg.agents.defaults.sandbox.docker.binds, [
      "/data/openclaw/media/inbound:/media/inbound:ro",
      "/data/openclaw/skills:/data/openclaw/skills:ro",
    ]);
  });

  it("removes legacy per-agent workspace and skills binds while preserving other binds", () => {
    const exportsRoot = join(stateDir, "exports-root");
    const workspaceRoot = join(stateDir, "workspaces");
    const workspaceDir = join(workspaceRoot, "wecom-dm-user5");
    const cfg = {
      channels: { wecom: { workspaceExportsRoot: exportsRoot } },
      agents: {
        list: [
          { id: "main", heartbeat: {} },
          {
            id: "wecom-dm-user5",
            workspace: workspaceDir,
            heartbeat: {},
            sandbox: {
              docker: {
                binds: [
                  `${workspaceDir}:/workspace:rw`,
                  `${workspaceDir}/skills:/workspace/skills:rw`,
                  "/data/shared:/data/shared:ro",
                ],
              },
            },
          },
        ],
      },
    };

    const result = reconcileAgentExportsSandboxBinds(cfg);

    const entry = cfg.agents.list[1];
    const exportsDir = join(exportsRoot, "wecom-dm-user5");
    assert.equal(result.changed, true);
    assert.deepEqual(entry.sandbox.docker.binds, [
      "/data/shared:/data/shared:ro",
      `${exportsDir}:/workspace/exports:rw`,
      `${workspaceDir}/imports:/workspace/imports:rw`,
    ]);
    assert.equal(existsSync(join(workspaceDir, "skills")), true);
    assert.equal(existsSync(join(workspaceDir, "imports")), true);
  });

  it("reconciles every non-main agent and skips main", () => {
    const exportsRoot = join(stateDir, "exports-root");
    const cfg = {
      channels: { wecom: { workspaceExportsRoot: exportsRoot } },
      agents: {
        list: [
          { id: "main", heartbeat: {} },
          { id: "wecom-dm-a", heartbeat: {} },
          { id: "wecom-group-b", heartbeat: {} },
        ],
      },
    };

    const result = reconcileAgentExportsSandboxBinds(cfg);

    assert.equal(result.changed, true);
    assert.deepEqual(result.updatedAgentIds, ["wecom-dm-a", "wecom-group-b"]);
    assert.equal(cfg.agents.list[0].sandbox, undefined);
    for (const agentId of ["wecom-dm-a", "wecom-group-b"]) {
      const entry = cfg.agents.list.find((agent) => agent.id === agentId);
      const exportsDir = join(exportsRoot, agentId);
      assert.equal(existsSync(exportsDir), true);
      const importsDir = `/data/openclaw/workspaces/${agentId}/imports`;
      assert.deepEqual(entry.sandbox.docker.binds, [
        `${exportsDir}:/workspace/exports:rw`,
        `${importsDir}:/workspace/imports:rw`,
      ]);
    }
  });
});


describe("seedAgentWorkspace", () => {
  let originalStateDir;
  let stateDir;
  let templateDir;

  beforeEach(() => {
    clearTemplateMtimeCache();
    originalStateDir = process.env.OPENCLAW_STATE_DIR;
    stateDir = mkdtempSync(join(tmpdir(), "seed-state-"));
    templateDir = mkdtempSync(join(tmpdir(), "seed-tpl-"));
    process.env.OPENCLAW_STATE_DIR = stateDir;
  });

  afterEach(() => {
    if (originalStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = originalStateDir;
    }
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(templateDir, { recursive: true, force: true });
  });

  it("copies system-prompt.md from template to agent workspace", () => {
    const content = "You are IT小刘, a helpful IT assistant.";
    writeFileSync(join(templateDir, "system-prompt.md"), content);

    seedAgentWorkspace("wecom-dm-test", {}, templateDir);

    const dest = join(stateDir, "workspace-wecom-dm-test", "system-prompt.md");
    assert.equal(existsSync(dest), true);
    assert.equal(readFileSync(dest, "utf8"), content);
  });

  it("uses agents.defaults.workspace as the base for non-default agents", () => {
    const configuredRoot = join(stateDir, "configured-workspaces");
    const cfg = {
      agents: {
        defaults: { workspace: configuredRoot },
        list: [{ id: "main" }, { id: "wecom-dm-testcfg" }],
      },
    };
    writeFileSync(join(templateDir, "system-prompt.md"), "configured root");

    seedAgentWorkspace("wecom-dm-testcfg", cfg, templateDir);

    const dest = join(configuredRoot, "wecom-dm-testcfg", "system-prompt.md");
    assert.equal(existsSync(dest), true);
    assert.equal(readFileSync(dest, "utf8"), "configured root");
  });

  it("copies IDENTITY.md alongside system-prompt.md", () => {
    writeFileSync(join(templateDir, "system-prompt.md"), "system prompt");
    writeFileSync(join(templateDir, "IDENTITY.md"), "identity");
    writeFileSync(join(templateDir, "CLAUDE.md"), "claude");

    seedAgentWorkspace("wecom-dm-test2", {}, templateDir);

    const wsDir = join(stateDir, "workspace-wecom-dm-test2");
    assert.equal(existsSync(join(wsDir, "system-prompt.md")), true);
    assert.equal(existsSync(join(wsDir, "IDENTITY.md")), true);
    assert.equal(existsSync(join(wsDir, "CLAUDE.md")), true);
    assert.equal(existsSync(join(wsDir, ".openclaw", "wecom-template-state.json")), true);
  });

  it("skips non-bootstrap files in template directory", () => {
    writeFileSync(join(templateDir, "system-prompt.md"), "sp");
    writeFileSync(join(templateDir, "random-notes.txt"), "notes");

    seedAgentWorkspace("wecom-dm-test3", {}, templateDir);

    const wsDir = join(stateDir, "workspace-wecom-dm-test3");
    assert.equal(existsSync(join(wsDir, "system-prompt.md")), true);
    assert.equal(existsSync(join(wsDir, "random-notes.txt")), false);
  });

  it("does not fail when template has no system-prompt.md (backward compat)", () => {
    writeFileSync(join(templateDir, "IDENTITY.md"), "identity only");

    seedAgentWorkspace("wecom-dm-test4", {}, templateDir);

    const wsDir = join(stateDir, "workspace-wecom-dm-test4");
    assert.equal(existsSync(join(wsDir, "IDENTITY.md")), true);
    assert.equal(existsSync(join(wsDir, "system-prompt.md")), false);
  });

  it("seeds BOOTSTRAP.md before memory markers exist", () => {
    writeFileSync(join(templateDir, "BOOTSTRAP.md"), "plugin bootstrap");
    writeFileSync(join(templateDir, "IDENTITY.md"), "identity");

    seedAgentWorkspace("wecom-dm-bootstrap", {}, templateDir);

    const wsDir = join(stateDir, "workspace-wecom-dm-bootstrap");
    assert.equal(existsSync(join(wsDir, "IDENTITY.md")), true);
    assert.equal(readFileSync(join(wsDir, "BOOTSTRAP.md"), "utf8"), "plugin bootstrap");
  });

  it("does not seed BOOTSTRAP.md when memory directory exists", () => {
    writeFileSync(join(templateDir, "BOOTSTRAP.md"), "plugin bootstrap");
    const wsDir = join(stateDir, "workspace-wecom-dm-no-bootstrap-memory-dir");
    mkdirSync(join(wsDir, "memory"), { recursive: true });

    seedAgentWorkspace("wecom-dm-no-bootstrap-memory-dir", {}, templateDir);

    assert.equal(existsSync(join(wsDir, "BOOTSTRAP.md")), false);
  });

  it("does not seed BOOTSTRAP.md when MEMORY.md exists", () => {
    writeFileSync(join(templateDir, "BOOTSTRAP.md"), "plugin bootstrap");
    const wsDir = join(stateDir, "workspace-wecom-dm-no-bootstrap-memory-file");
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, "MEMORY.md"), "# long-term memory");

    seedAgentWorkspace("wecom-dm-no-bootstrap-memory-file", {}, templateDir);

    assert.equal(existsSync(join(wsDir, "BOOTSTRAP.md")), false);
  });

  it("does not overwrite workspace file after state exists", () => {
    writeFileSync(join(templateDir, "system-prompt.md"), "template");

    seedAgentWorkspace("wecom-dm-nochange", {}, templateDir);
    const dest = join(stateDir, "workspace-wecom-dm-nochange", "system-prompt.md");

    writeFileSync(dest, "user modified");
    writeFileSync(join(templateDir, "system-prompt.md"), "template updated");

    seedAgentWorkspace("wecom-dm-nochange", {}, templateDir);
    assert.equal(readFileSync(dest, "utf8"), "user modified");
  });

  it("migrates legacy workspace to state without overwriting existing files", () => {
    const wsDir = join(stateDir, "workspace-wecom-dm-legacy");
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, "IDENTITY.md"), "legacy identity");
    writeFileSync(join(templateDir, "IDENTITY.md"), "template identity");

    seedAgentWorkspace("wecom-dm-legacy", {}, templateDir);

    assert.equal(readFileSync(join(wsDir, "IDENTITY.md"), "utf8"), "legacy identity");
    assert.equal(existsSync(join(wsDir, ".openclaw", "wecom-template-state.json")), true);
  });

  it("fills missing files after state exists without overwriting existing ones", () => {
    writeFileSync(join(templateDir, "system-prompt.md"), "sp-original");
    writeFileSync(join(templateDir, "IDENTITY.md"), "id-original");

    seedAgentWorkspace("wecom-dm-partial", {}, templateDir);
    const wsDir = join(stateDir, "workspace-wecom-dm-partial");
    writeFileSync(join(wsDir, "IDENTITY.md"), "id-user-edit");
    rmSync(join(wsDir, "system-prompt.md"));
    writeFileSync(join(templateDir, "system-prompt.md"), "sp-updated");

    seedAgentWorkspace("wecom-dm-partial", {}, templateDir);

    assert.equal(readFileSync(join(wsDir, "system-prompt.md"), "utf8"), "sp-updated");
    assert.equal(readFileSync(join(wsDir, "IDENTITY.md"), "utf8"), "id-user-edit");
  });

  it("copies configured extra template files and directories", () => {
    mkdirSync(join(templateDir, "scripts"), { recursive: true });
    writeFileSync(join(templateDir, "scripts", "helper.py"), "print('ok')\n");
    writeFileSync(join(templateDir, "requirements.txt"), "requests\n");
    writeFileSync(join(templateDir, "system-prompt.md"), "sp");

    seedAgentWorkspace(
      "wecom-dm-extra",
      {
        channels: {
          wecom: {
            workspaceTemplateExtraFiles: ["scripts/", "requirements.txt"],
          },
        },
      },
      templateDir,
    );

    const wsDir = join(stateDir, "workspace-wecom-dm-extra");
    assert.equal(readFileSync(join(wsDir, "scripts", "helper.py"), "utf8"), "print('ok')\n");
    assert.equal(readFileSync(join(wsDir, "requirements.txt"), "utf8"), "requests\n");
    assert.equal(readFileSync(join(wsDir, "system-prompt.md"), "utf8"), "sp");
  });

  it("skips unsafe extra template entries", () => {
    writeFileSync(join(templateDir, "system-prompt.md"), "sp");
    writeFileSync(join(templateDir, ".env"), "SECRET=1");

    seedAgentWorkspace(
      "wecom-dm-unsafe-extra",
      {
        channels: {
          wecom: {
            workspaceTemplateExtraFiles: [".env", "../outside.py"],
          },
        },
      },
      templateDir,
    );

    const wsDir = join(stateDir, "workspace-wecom-dm-unsafe-extra");
    assert.equal(existsSync(join(wsDir, ".env")), false);
    assert.equal(existsSync(join(wsDir, "outside.py")), false);
    assert.equal(readFileSync(join(wsDir, "system-prompt.md"), "utf8"), "sp");
  });
});

describe("resolveAgentWorkspaceDirLocal", () => {
  it("keeps legacy state-dir fallback when no default workspace is configured", () => {
    const stateDir = process.env.OPENCLAW_STATE_DIR || join(process.env.HOME || "/root", ".openclaw");
    const resolved = resolveAgentWorkspaceDirLocal("wecom-dm-test");
    assert.equal(resolved, join(stateDir, "workspace-wecom-dm-test"));
  });

  it("matches openclaw core by nesting non-default agents under agents.defaults.workspace", () => {
    const resolved = resolveAgentWorkspaceDirLocal("wecom-dm-lirui", {
      agents: {
        defaults: { workspace: "/data/openclaw/workspace" },
        list: [{ id: "main" }, { id: "wecom-dm-lirui" }],
      },
    });
    assert.equal(resolved, "/data/openclaw/workspace/wecom-dm-lirui");
  });
});
