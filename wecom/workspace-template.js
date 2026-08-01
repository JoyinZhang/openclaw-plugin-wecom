import {
  chmodSync,
  chownSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { logger } from "../logger.js";
import { BOOTSTRAP_FILENAMES } from "./constants.js";
import {
  getEnsureDynamicAgentWriteQueue,
  getEnsuredDynamicAgentIds,
  getOpenclawConfig,
  getRuntime,
  setEnsureDynamicAgentWriteQueue,
  setOpenclawConfig,
} from "./state.js";

function expandTilde(p) {
  if (!p || !p.startsWith("~")) return p;
  return join(homedir(), p.slice(1));
}

function normalizeAgentId(agentId) {
  return String(agentId || "").trim() || "main";
}

function resolveDefaultAgentIdLocal(config) {
  const list = Array.isArray(config?.agents?.list) ? config.agents.list.filter(Boolean) : [];
  if (list.length === 0) {
    return "main";
  }

  const defaults = list.filter((entry) => entry?.default);
  return normalizeAgentId(defaults[0]?.id ?? list[0]?.id ?? "main");
}

// --- mtime caches for force-reseed ---
const _templateMtimeCache = new Map();   // templateDir → { maxMtimeMs, checkedAt }
const TEMPLATE_MTIME_CACHE_TTL_MS = 60_000;
const TEMPLATE_STATE_DIRNAME = ".openclaw";
const TEMPLATE_STATE_FILENAME = "wecom-template-state.json";
const TEMPLATE_STATE_VERSION = 1;


const DEFAULT_AGENT_EXPORTS_ROOT = "/data/openclaw/exports";
const DEFAULT_SHARED_SKILLS_ROOT = "/data/openclaw/skills";
const DEFAULT_SANDBOX_UID = 1000;
const DEFAULT_SANDBOX_GID = 1000;
const AGENT_WORKSPACE_CONTAINER_PATH = "/workspace";
const AGENT_SKILLS_CONTAINER_PATH = "/workspace/skills";
const AGENT_EXPORTS_CONTAINER_PATH = "/workspace/exports";
const AGENT_IMPORTS_CONTAINER_PATH = "/workspace/imports";
const WECOM_MCP_TOOL_NAME = "wecom_mcp";

function parseOwnershipId(value, fallback) {
  const parsed = Number.parseInt(String(value ?? "").trim(), 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * 解析 Sandbox 运行用户的 UID/GID。
 * 依赖企微频道配置或环境变量；创建单个任务脚本时用于设置精确属主。
 *
 * @param {object} config OpenClaw 完整配置。
 * @returns {{uid: number, gid: number}} Sandbox 文件属主。
 */
export function resolveSandboxOwner(config = {}) {
  const channelConfig = config?.channels?.wecom;
  const uid = parseOwnershipId(
    channelConfig?.sandboxUid ??
      channelConfig?.config?.sandboxUid ??
      process.env.WECOM_SANDBOX_UID ??
      process.env.OPENCLAW_SANDBOX_UID,
    DEFAULT_SANDBOX_UID,
  );
  const gid = parseOwnershipId(
    channelConfig?.sandboxGid ??
      channelConfig?.config?.sandboxGid ??
      process.env.WECOM_SANDBOX_GID ??
      process.env.OPENCLAW_SANDBOX_GID,
    DEFAULT_SANDBOX_GID,
  );
  return { uid, gid };
}

function ensureSandboxOwnedDirectory(dir, config, mode = 0o700) {
  const owner = resolveSandboxOwner(config);
  mkdirSync(dir, { recursive: true, mode });
  try {
    chmodSync(dir, mode);
  } catch (err) {
    logger.debug("WeCom: failed to chmod sandbox-managed directory", {
      dir,
      mode,
      error: err?.message || String(err),
    });
  }
  try {
    chownSync(dir, owner.uid, owner.gid);
  } catch (err) {
    logger.debug("WeCom: failed to chown sandbox-managed directory", {
      dir,
      uid: owner.uid,
      gid: owner.gid,
      error: err?.message || String(err),
    });
  }
  return owner;
}

function chownTreeRecursive(rootDir, owner) {
  if (!existsSync(rootDir)) {
    return;
  }

  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }

    let currentStat;
    try {
      currentStat = statSync(current);
    } catch (err) {
      logger.debug("WeCom: failed to stat sandbox-managed path", {
        dir: current,
        error: err?.message || String(err),
      });
      continue;
    }

    try {
      chownSync(current, owner.uid, owner.gid);
    } catch (err) {
      logger.debug("WeCom: failed to chown sandbox-managed path", {
        dir: current,
        uid: owner.uid,
        gid: owner.gid,
        error: err?.message || String(err),
      });
    }

    if (!currentStat.isDirectory()) {
      continue;
    }

    let children = [];
    try {
      children = readdirSync(current);
    } catch (err) {
      logger.debug("WeCom: failed to read sandbox-managed directory", {
        dir: current,
        error: err?.message || String(err),
      });
      continue;
    }

    for (const child of children) {
      stack.push(join(current, child));
    }
  }
}

function ensureSandboxOwnedTree(dir, config, mode = 0o700) {
  const owner = ensureSandboxOwnedDirectory(dir, config, mode);
  chownTreeRecursive(dir, owner);
}

const AGENT_WORKSPACES_ROOT = "/data/openclaw/workspaces";

function bindTargetsContainerPath(bind, containerPath) {
  return String(bind || "").includes(`:${containerPath}:`);
}

function isWorkspaceRootBind(bind) {
  return bindTargetsContainerPath(bind, AGENT_WORKSPACE_CONTAINER_PATH);
}

function isWorkspaceExportsBind(bind) {
  return bindTargetsContainerPath(bind, AGENT_EXPORTS_CONTAINER_PATH);
}

function isWorkspaceImportsBind(bind) {
  return bindTargetsContainerPath(bind, AGENT_IMPORTS_CONTAINER_PATH);
}

function isAgentSkillsBind(bind) {
  return bindTargetsContainerPath(bind, AGENT_SKILLS_CONTAINER_PATH);
}

function resolveSharedSkillsRootLocal(config = {}) {
  const channelConfig = config?.channels?.wecom;
  const configuredRoot =
    channelConfig?.sharedSkillsRoot ?? channelConfig?.config?.sharedSkillsRoot ?? process.env.WECOM_SHARED_SKILLS_ROOT;
  return resolve(expandTilde(String(configuredRoot || DEFAULT_SHARED_SKILLS_ROOT).trim()));
}

function ensureSharedSkillsExtraDir(cfg) {
  const sharedSkillsRoot = resolveSharedSkillsRootLocal(cfg);
  const existingExtraDirs = Array.isArray(cfg?.skills?.load?.extraDirs) ? cfg.skills.load.extraDirs : [];
  const hasSharedSkillsDir = existingExtraDirs.some(
    (dir) => resolve(expandTilde(String(dir || "").trim())) === sharedSkillsRoot,
  );
  if (hasSharedSkillsDir) {
    return false;
  }

  cfg.skills = {
    ...(cfg.skills || {}),
    load: {
      ...(cfg.skills?.load || {}),
      extraDirs: [...existingExtraDirs, sharedSkillsRoot],
    },
  };
  return true;
}

function ensureSharedSkillsSandboxDefaults(cfg) {
  if (!cfg.agents || typeof cfg.agents !== "object") {
    cfg.agents = {};
  }
  if (!cfg.agents.defaults || typeof cfg.agents.defaults !== "object") {
    cfg.agents.defaults = {};
  }

  const defaults = cfg.agents.defaults;
  const sandbox = defaults.sandbox && typeof defaults.sandbox === "object" ? defaults.sandbox : {};
  const docker = sandbox.docker && typeof sandbox.docker === "object" ? sandbox.docker : {};
  let changed = false;

  if (sandbox.workspaceAccess !== "rw") {
    sandbox.workspaceAccess = "rw";
    changed = true;
  }

  const sharedSkillsRoot = resolveSharedSkillsRootLocal(cfg);
  const desiredSharedSkillsBind = `${sharedSkillsRoot}:${sharedSkillsRoot}:ro`;
  const existingBinds = Array.isArray(docker.binds) ? docker.binds : [];
  const nextBinds = existingBinds.filter(
    (bind) => !isAgentSkillsBind(bind) && !bindTargetsContainerPath(bind, sharedSkillsRoot),
  );
  nextBinds.push(desiredSharedSkillsBind);

  const bindsChanged =
    existingBinds.length !== nextBinds.length || existingBinds.some((bind, index) => bind !== nextBinds[index]);
  if (bindsChanged) {
    docker.binds = nextBinds;
    changed = true;
  }

  sandbox.docker = docker;
  defaults.sandbox = sandbox;

  if (ensureSharedSkillsExtraDir(cfg)) {
    changed = true;
  }

  return changed;
}

export function ensureWeComMcpToolAllowlist(cfg, agentId) {
  const normalizedId = String(agentId || "").trim().toLowerCase();
  if (!normalizedId || normalizedId === "main" || !normalizedId.startsWith("wecom-")) {
    return false;
  }

  if (!cfg.agents || typeof cfg.agents !== "object") {
    cfg.agents = {};
  }
  const list = Array.isArray(cfg.agents.list) ? cfg.agents.list : [];
  const entry = list.find((agent) => agent?.id && String(agent.id).trim().toLowerCase() === normalizedId);
  if (!entry) {
    return false;
  }

  let changed = false;
  if (!entry.tools || typeof entry.tools !== "object" || Array.isArray(entry.tools)) {
    entry.tools = {};
    changed = true;
  }
  if (!Array.isArray(entry.tools.alsoAllow)) {
    entry.tools.alsoAllow = [];
    changed = true;
  }
  if (!entry.tools.alsoAllow.includes(WECOM_MCP_TOOL_NAME)) {
    entry.tools.alsoAllow.push(WECOM_MCP_TOOL_NAME);
    changed = true;
  }

  if (!entry.tools.sandbox || typeof entry.tools.sandbox !== "object" || Array.isArray(entry.tools.sandbox)) {
    entry.tools.sandbox = {};
    changed = true;
  }
  if (!entry.tools.sandbox.tools || typeof entry.tools.sandbox.tools !== "object" || Array.isArray(entry.tools.sandbox.tools)) {
    entry.tools.sandbox.tools = {};
    changed = true;
  }
  if (!Array.isArray(entry.tools.sandbox.tools.alsoAllow)) {
    entry.tools.sandbox.tools.alsoAllow = [];
    changed = true;
  }
  if (!entry.tools.sandbox.tools.alsoAllow.includes(WECOM_MCP_TOOL_NAME)) {
    entry.tools.sandbox.tools.alsoAllow.push(WECOM_MCP_TOOL_NAME);
    changed = true;
  }

  return changed;
}

export function ensureAgentWorkspaceSandboxBind(cfg, agentId) {
  const normalizedId = String(agentId || "").trim().toLowerCase();
  if (!normalizedId || normalizedId === "main") {
    return false;
  }

  if (!cfg.agents || typeof cfg.agents !== "object") {
    cfg.agents = {};
  }
  const list = Array.isArray(cfg.agents.list) ? cfg.agents.list : [];
  const entry = list.find((agent) => agent?.id && String(agent.id).trim().toLowerCase() === normalizedId);
  if (!entry) {
    return false;
  }

  const workspacePath = `${AGENT_WORKSPACES_ROOT}/${normalizedId}`;
  let changed = false;
  if (!entry.workspace) {
    entry.workspace = workspacePath;
    changed = true;
  }

  ensureSandboxOwnedTree(resolveAgentWorkspaceDirLocal(normalizedId, cfg), cfg, 0o700);

  const existingBinds = Array.isArray(entry.sandbox?.docker?.binds) ? entry.sandbox.docker.binds : [];
  const nextBinds = existingBinds.filter((bind) => !isWorkspaceRootBind(bind));
  const bindsChanged =
    existingBinds.length !== nextBinds.length || existingBinds.some((bind, index) => bind !== nextBinds[index]);
  if (!bindsChanged) {
    return changed;
  }

  entry.sandbox = {
    ...(entry.sandbox || {}),
    docker: {
      ...(entry.sandbox?.docker || {}),
      binds: nextBinds,
    },
  };
  return true;
}

export function ensureAgentSkillsSandboxBind(cfg, agentId) {
  const normalizedId = String(agentId || "").trim().toLowerCase();
  if (!normalizedId || normalizedId === "main") {
    return false;
  }

  if (!cfg.agents || typeof cfg.agents !== "object") {
    cfg.agents = {};
  }
  const list = Array.isArray(cfg.agents.list) ? cfg.agents.list : [];
  const entry = list.find((agent) => agent?.id && String(agent.id).trim().toLowerCase() === normalizedId);
  if (!entry) {
    return false;
  }

  const workspacePath = resolveAgentWorkspaceDirLocal(normalizedId, cfg);
  ensureSandboxOwnedTree(join(workspacePath, "skills"), cfg, 0o700);

  const existingBinds = Array.isArray(entry.sandbox?.docker?.binds) ? entry.sandbox.docker.binds : [];
  const nextBinds = existingBinds.filter((bind) => !isAgentSkillsBind(bind));
  const bindsChanged =
    existingBinds.length !== nextBinds.length || existingBinds.some((bind, index) => bind !== nextBinds[index]);
  if (!bindsChanged) {
    return false;
  }

  entry.sandbox = {
    ...(entry.sandbox || {}),
    docker: {
      ...(entry.sandbox?.docker || {}),
      binds: nextBinds,
    },
  };
  return true;
}

function resolveAgentExportsRootLocal(config = {}) {
  const channelConfig = config?.channels?.wecom;
  const configuredRoot =
    channelConfig?.workspaceExportsRoot ?? channelConfig?.config?.workspaceExportsRoot ?? process.env.WECOM_WORKSPACE_EXPORTS_ROOT;
  return resolve(expandTilde(String(configuredRoot || DEFAULT_AGENT_EXPORTS_ROOT).trim()));
}

export function resolveAgentExportsDirLocal(agentId, config = {}) {
  const normalizedId = String(agentId || "").trim().toLowerCase();
  return join(resolveAgentExportsRootLocal(config), normalizedId || "main");
}

export function ensureAgentExportsSandboxBind(cfg, agentId) {
  const normalizedId = String(agentId || "").trim().toLowerCase();
  if (!normalizedId || normalizedId === "main") {
    return false;
  }

  if (!cfg.agents || typeof cfg.agents !== "object") {
    cfg.agents = {};
  }
  const list = Array.isArray(cfg.agents.list) ? cfg.agents.list : [];
  const entry = list.find((agent) => agent?.id && String(agent.id).trim().toLowerCase() === normalizedId);
  if (!entry) {
    return false;
  }

  const exportsDir = resolveAgentExportsDirLocal(normalizedId, cfg);
  ensureSandboxOwnedTree(exportsDir, cfg, 0o700);

  const desiredBind = `${exportsDir}:${AGENT_EXPORTS_CONTAINER_PATH}:rw`;
  const existingBinds = Array.isArray(entry.sandbox?.docker?.binds) ? entry.sandbox.docker.binds : [];
  const nextBinds = existingBinds.filter((bind) => !isWorkspaceExportsBind(bind));
  nextBinds.push(desiredBind);

  const unchanged =
    existingBinds.length === nextBinds.length && existingBinds.every((bind, index) => bind === nextBinds[index]);
  if (unchanged) {
    return false;
  }

  entry.sandbox = {
    ...(entry.sandbox || {}),
    docker: {
      ...(entry.sandbox?.docker || {}),
      binds: nextBinds,
    },
  };
  return true;
}


export function resolveAgentImportsDirLocal(agentId, config = {}) {
  const normalizedId = String(agentId || "").trim().toLowerCase();
  return join(resolveAgentWorkspaceDirLocal(normalizedId || "main", config), "imports");
}

export function ensureAgentImportsSandboxBind(cfg, agentId) {
  const normalizedId = String(agentId || "").trim().toLowerCase();
  if (!normalizedId || normalizedId === "main") {
    return false;
  }

  if (!cfg.agents || typeof cfg.agents !== "object") {
    cfg.agents = {};
  }
  const list = Array.isArray(cfg.agents.list) ? cfg.agents.list : [];
  const entry = list.find((agent) => agent?.id && String(agent.id).trim().toLowerCase() === normalizedId);
  if (!entry) {
    return false;
  }

  const importsDir = resolveAgentImportsDirLocal(normalizedId, cfg);
  ensureSandboxOwnedTree(importsDir, cfg, 0o700);

  const desiredBind = importsDir + ":" + AGENT_IMPORTS_CONTAINER_PATH + ":rw";
  const existingBinds = Array.isArray(entry.sandbox?.docker?.binds) ? entry.sandbox.docker.binds : [];
  const nextBinds = existingBinds.filter((bind) => !isWorkspaceImportsBind(bind));
  nextBinds.push(desiredBind);

  const unchanged =
    existingBinds.length === nextBinds.length && existingBinds.every((bind, index) => bind === nextBinds[index]);
  if (unchanged) {
    return false;
  }

  entry.sandbox = {
    ...(entry.sandbox || {}),
    docker: {
      ...(entry.sandbox?.docker || {}),
      binds: nextBinds,
    },
  };
  return true;
}

export function reconcileAgentExportsSandboxBinds(cfg) {
  const defaultsChanged = ensureSharedSkillsSandboxDefaults(cfg);
  const list = Array.isArray(cfg?.agents?.list) ? cfg.agents.list : [];
  const updatedAgentIds = [];
  for (const entry of list) {
    const agentId = String(entry?.id || "").trim().toLowerCase();
    if (!agentId || agentId === "main") {
      continue;
    }
    const toolAllowlistChanged = ensureWeComMcpToolAllowlist(cfg, agentId);
    const workspaceChanged = ensureAgentWorkspaceSandboxBind(cfg, agentId);
    const skillsChanged = ensureAgentSkillsSandboxBind(cfg, agentId);
    const exportsChanged = ensureAgentExportsSandboxBind(cfg, agentId);
    const importsChanged = ensureAgentImportsSandboxBind(cfg, agentId);
    if (toolAllowlistChanged || workspaceChanged || skillsChanged || exportsChanged || importsChanged) {
      updatedAgentIds.push(agentId);
    }
  }

  return {
    changed: defaultsChanged || updatedAgentIds.length > 0,
    defaultsChanged,
    updatedAgentIds,
  };
}


function getTemplateMaxMtimeMs(templateDir) {
  const now = Date.now();
  const cached = _templateMtimeCache.get(templateDir);
  if (cached && now - cached.checkedAt < TEMPLATE_MTIME_CACHE_TTL_MS) {
    return cached.maxMtimeMs;
  }

  let maxMtimeMs = 0;
  const files = readdirSync(templateDir);
  for (const file of files) {
    if (!BOOTSTRAP_FILENAMES.has(file)) continue;
    const st = statSync(join(templateDir, file));
    if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
  }

  _templateMtimeCache.set(templateDir, { maxMtimeMs, checkedAt: now });
  return maxMtimeMs;
}

export function clearTemplateMtimeCache({ agentSeedCache = true } = {}) {
  _templateMtimeCache.clear();
  void agentSeedCache;
}

/**
 * Resolve the agent workspace directory for a given agentId.
 * Mirrors openclaw core's resolveAgentWorkspaceDir logic, including
 * agents.defaults.workspace as the base directory for non-default agents.
 */
export function resolveAgentWorkspaceDirLocal(agentId, config = {}) {
  const normalizedAgentId = normalizeAgentId(agentId);
  const list = Array.isArray(config?.agents?.list) ? config.agents.list.filter(Boolean) : [];
  const agentEntry = list.find((entry) => normalizeAgentId(entry?.id) === normalizedAgentId);
  const configuredWorkspace = String(agentEntry?.workspace ?? "").trim();
  if (configuredWorkspace) {
    return expandTilde(configuredWorkspace);
  }

  const stateDir =
    process.env.OPENCLAW_STATE_DIR?.trim() ||
    join(process.env.HOME || "/root", ".openclaw");
  const defaultWorkspace = String(config?.agents?.defaults?.workspace ?? "").trim();
  if (normalizedAgentId === resolveDefaultAgentIdLocal(config)) {
    return defaultWorkspace ? expandTilde(defaultWorkspace) : join(stateDir, "workspace");
  }

  if (defaultWorkspace) {
    return join(expandTilde(defaultWorkspace), normalizedAgentId);
  }

  return join(stateDir, `workspace-${normalizedAgentId}`);
}

/**
 * Read the workspace template dir from plugin config.
 * Config key: channels.wecom.workspaceTemplate
 */
export function getWorkspaceTemplateDir(config) {
  return config?.channels?.wecom?.workspaceTemplate?.trim() || null;
}

function hasWorkspaceMemoryMarkers(workspaceDir) {
  return existsSync(join(workspaceDir, "memory")) || existsSync(join(workspaceDir, "MEMORY.md"));
}

function resolveTemplateStatePath(workspaceDir) {
  return join(workspaceDir, TEMPLATE_STATE_DIRNAME, TEMPLATE_STATE_FILENAME);
}

function readTemplateState(workspaceDir) {
  const statePath = resolveTemplateStatePath(workspaceDir);
  if (!existsSync(statePath)) {
    return null;
  }

  try {
    const raw = readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return null;
    }

    return {
      version: parsed.version,
      seededAt: typeof parsed.seededAt === "string" ? parsed.seededAt : null,
      templateDir: typeof parsed.templateDir === "string" ? parsed.templateDir : null,
      seededFiles: Array.isArray(parsed.seededFiles)
        ? parsed.seededFiles.filter((file) => typeof file === "string")
        : [],
      templateMtimeMs:
        typeof parsed.templateMtimeMs === "number" && Number.isFinite(parsed.templateMtimeMs)
          ? parsed.templateMtimeMs
          : null,
      migratedFromLegacy: parsed.migratedFromLegacy === true,
    };
  } catch {
    return null;
  }
}

function writeTemplateState(workspaceDir, state) {
  const statePath = resolveTemplateStatePath(workspaceDir);
  const stateDir = join(workspaceDir, TEMPLATE_STATE_DIRNAME);
  mkdirSync(stateDir, { recursive: true });

  const payload = `${JSON.stringify(
    {
      version: TEMPLATE_STATE_VERSION,
      seededAt: state.seededAt,
      templateDir: state.templateDir,
      seededFiles: [...new Set(state.seededFiles)].sort(),
      templateMtimeMs: state.templateMtimeMs,
      migratedFromLegacy: state.migratedFromLegacy === true,
    },
    null,
    2,
  )}\n`;
  const tmpPath = `${statePath}.tmp-${process.pid}-${Date.now().toString(36)}`;
  writeFileSync(tmpPath, payload, "utf8");
  renameSync(tmpPath, statePath);
}

function collectExistingSeededFiles(workspaceDir, templateFiles) {
  return templateFiles.filter((file) => existsSync(join(workspaceDir, file)));
}

function getWorkspaceTemplateExtraFiles(config) {
  const values = config?.channels?.wecom?.workspaceTemplateExtraFiles;
  if (!Array.isArray(values)) {
    return [];
  }
  return values.map((entry) => String(entry ?? "").trim()).filter(Boolean);
}

function isUnsafeTemplateRelativePath(file) {
  const raw = String(file ?? "").trim();
  const normalized = raw.replace(/\\/g, "/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.startsWith("../") ||
    normalized.includes("/../")
  ) {
    return true;
  }
  return normalized
    .split("/")
    .some((part) => part === ".git" || part === "node_modules" || part === ".env" || part.startsWith(".env."));
}

function isPathInside(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function collectDirectoryFiles(rootDir, dir, baseRel, out) {
  for (const entry of readdirSync(dir)) {
    const relPath = join(baseRel, entry);
    if (isUnsafeTemplateRelativePath(relPath)) {
      continue;
    }
    const absolute = join(rootDir, relPath);
    const st = statSync(absolute);
    if (st.isDirectory()) {
      collectDirectoryFiles(rootDir, absolute, relPath, out);
    } else if (st.isFile()) {
      out.add(relPath);
    }
  }
}

function collectTemplateFiles(config, templateDir) {
  const files = new Set(readdirSync(templateDir).filter((file) => BOOTSTRAP_FILENAMES.has(file)));
  const root = resolve(templateDir);

  for (const entry of getWorkspaceTemplateExtraFiles(config)) {
    if (isUnsafeTemplateRelativePath(entry)) {
      logger.warn("WeCom: skipped unsafe workspaceTemplateExtraFiles entry", { entry });
      continue;
    }
    const relEntry = entry.replace(/\\/g, "/").replace(/^\/+/, "");
    const absolute = resolve(root, relEntry);
    if (!isPathInside(root, absolute) || !existsSync(absolute)) {
      logger.warn("WeCom: skipped missing or escaping workspaceTemplateExtraFiles entry", { entry });
      continue;
    }
    const st = statSync(absolute);
    if (st.isDirectory()) {
      collectDirectoryFiles(root, absolute, relEntry, files);
    } else if (st.isFile()) {
      files.add(relEntry);
    }
  }

  return [...files];
}

/**
 * Copy selected template files into a dynamic agent workspace.
 * BOOTSTRAP.md may be synced only before user memory markers appear; once the
 * workspace has memory/ or MEMORY.md, bootstrap is treated as completed and is
 * never re-seeded by the plugin.
 * Silently skips if workspaceTemplate is not configured or directory is missing.
 *
 * @param {string} agentId
 * @param {object} config - OpenClaw config
 * @param {string} [overrideTemplateDir] - Optional per-account template directory
 */
export function seedAgentWorkspace(agentId, config, overrideTemplateDir) {
  const rawTemplateDir = overrideTemplateDir || getWorkspaceTemplateDir(config);
  const templateDir = expandTilde(rawTemplateDir);
  if (!templateDir) {
    return;
  }

  if (!existsSync(templateDir)) {
    logger.warn("WeCom: workspace template dir not found, skipping seed", { templateDir });
    return;
  }

  const workspaceDir = resolveAgentWorkspaceDirLocal(agentId, config);
  const workspaceExistedBefore = existsSync(workspaceDir);

  try {
    const templateMaxMtimeMs = getTemplateMaxMtimeMs(templateDir);
    mkdirSync(workspaceDir, { recursive: true });

    const templateFiles = collectTemplateFiles(config, templateDir);
    let state = readTemplateState(workspaceDir);
    const isLegacyWorkspace = !state && workspaceExistedBefore;
    const isFirstSeed = !state && !workspaceExistedBefore;

    if (!state) {
      state = {
        version: TEMPLATE_STATE_VERSION,
        seededAt: new Date().toISOString(),
        templateDir,
        seededFiles: isLegacyWorkspace ? collectExistingSeededFiles(workspaceDir, templateFiles) : [],
        templateMtimeMs: templateMaxMtimeMs,
        migratedFromLegacy: isLegacyWorkspace,
      };
    }

    const bootstrapAllowed = !hasWorkspaceMemoryMarkers(workspaceDir);
    for (const file of templateFiles) {
      if (file === "BOOTSTRAP.md" && !bootstrapAllowed) {
        continue;
      }
      const src = join(templateDir, file);
      const dest = join(workspaceDir, file);
      if (existsSync(dest)) {
        if (!isFirstSeed) {
          continue;
        }
        mkdirSync(join(dest, ".."), { recursive: true });
        copyFileSync(src, dest);
        logger.info("WeCom: re-seeded workspace file", { agentId, file, isFirstSeed });
      } else {
        mkdirSync(join(dest, ".."), { recursive: true });
        copyFileSync(src, dest);
        logger.info("WeCom: seeded workspace file", { agentId, file });
      }
      state.seededFiles.push(file);
    }

    state.templateDir = templateDir;
    state.templateMtimeMs = templateMaxMtimeMs;
    writeTemplateState(workspaceDir, state);
    ensureSandboxOwnedTree(workspaceDir, config, 0o700);
  } catch (err) {
    logger.warn("WeCom: failed to seed agent workspace", {
      agentId,
      error: err?.message || String(err),
    });
  }
}

/** 判断 heartbeat 是否为没有任何显式设置的空对象。 */
function isEmptyHeartbeat(heartbeat) {
  return Boolean(
    heartbeat &&
      typeof heartbeat === "object" &&
      !Array.isArray(heartbeat) &&
      Object.keys(heartbeat).length === 0,
  );
}

/** 判断 Agent ID 是否属于企微动态私聊或群聊 Agent。 */
function isDynamicWecomAgentId(agentId) {
  return /^wecom-(?:(?:.+)-)?(?:dm|group)-.+$/.test(agentId);
}

/**
 * 修正会触发 OpenClaw 默认心跳的空配置。
 * 依赖 agents.list 的显式条目；管理员迁移脚本调用，非空自定义 heartbeat 始终保留。
 *
 * @param {object} cfg OpenClaw 完整配置。
 * @returns {{changed: boolean, mainChanged: boolean, updatedAgentIds: string[]}} 迁移结果。
 */
export function reconcileAgentHeartbeatConfig(cfg) {
  const agentEntries = Array.isArray(cfg?.agents?.list) ? cfg.agents.list : [];
  let mainChanged = false;
  const updatedAgentIds = [];

  for (const entry of agentEntries) {
    const normalizedId = String(entry?.id ?? "").trim().toLowerCase();
    if (normalizedId === "main") {
      if (entry.heartbeat == null || isEmptyHeartbeat(entry.heartbeat)) {
        entry.heartbeat = { every: "0m" };
        mainChanged = true;
      }
      continue;
    }
    if (isDynamicWecomAgentId(normalizedId) && isEmptyHeartbeat(entry?.heartbeat)) {
      delete entry.heartbeat;
      updatedAgentIds.push(normalizedId);
    }
  }

  return {
    changed: mainChanged || updatedAgentIds.length > 0,
    mainChanged,
    updatedAgentIds,
  };
}

export function upsertAgentIdOnlyEntry(cfg, agentId, baseAgentId) {
  const normalizedId = String(agentId || "")
    .trim()
    .toLowerCase();
  if (!normalizedId) {
    return false;
  }

  if (!cfg.agents || typeof cfg.agents !== "object") {
    cfg.agents = {};
  }

  const currentList = Array.isArray(cfg.agents.list) ? cfg.agents.list : [];
  const existingIds = new Set(
    currentList
      .map((entry) => (entry && typeof entry.id === "string" ? entry.id.trim().toLowerCase() : ""))
      .filter(Boolean),
  );

  let changed = false;
  const nextList = [...currentList];

  // 首次创建列表时显式禁用 main 心跳，避免 OpenClaw 自动恢复默认 30 分钟心跳。
  // 新增动态 Agent 时也补齐缺失的 main 禁用配置，但保留非空自定义 heartbeat。
  if (nextList.length === 0) {
    nextList.push({ id: "main", heartbeat: { every: "0m" } });
    existingIds.add("main");
    changed = true;
  } else if (!existingIds.has(normalizedId)) {
    // main 条目仅在创建新动态 Agent 时补齐，避免无关的既有条目更新产生配置写入。
    const mainEntry = nextList.find(
      (entry) => String(entry?.id ?? "").trim().toLowerCase() === "main",
    );
    if (mainEntry && (mainEntry.heartbeat == null || isEmptyHeartbeat(mainEntry.heartbeat))) {
      mainEntry.heartbeat = { every: "0m" };
      changed = true;
    }
  }

  if (!existingIds.has(normalizedId)) {
    const entry = { id: normalizedId };

    // 继承基础 Agent 的模型、子 Agent 和工具设置，动态 Agent 不继承 heartbeat。
    if (baseAgentId) {
      const baseEntry = currentList.find(
        (e) => e && typeof e.id === "string" && e.id === baseAgentId,
      );
      if (baseEntry) {
        for (const key of ["model", "subagents", "tools"]) {
          if (baseEntry[key] != null) {
            entry[key] = JSON.parse(JSON.stringify(baseEntry[key]));
          }
        }
      }
    }

    nextList.push(entry);
    changed = true;
  } else if (baseAgentId) {
    // Backfill missing inheritable properties on existing entries that were
    // persisted before the inheritance logic was added.
    const existingEntry = nextList.find(
      (e) => e && typeof e.id === "string" && e.id.trim().toLowerCase() === normalizedId,
    );
    if (existingEntry) {
      const baseEntry = currentList.find(
        (e) => e && typeof e.id === "string" && e.id === baseAgentId,
      );
      if (baseEntry) {
        for (const key of ["model", "subagents", "tools"]) {
          if (existingEntry[key] == null && baseEntry[key] != null) {
            existingEntry[key] = JSON.parse(JSON.stringify(baseEntry[key]));
            changed = true;
          }
        }
      }
    }
  }

  if (changed) {
    cfg.agents.list = nextList;
  }

  return changed;
}

export async function ensureDynamicAgentListed(agentId, templateDir, baseAgentId) {
  const normalizedId = String(agentId || "")
    .trim()
    .toLowerCase();
  if (!normalizedId) {
    return;
  }

  if (getEnsuredDynamicAgentIds().has(normalizedId)) {
    return;
  }

  const runtime = getRuntime();
  const configRuntime = runtime?.config;
  if (!configRuntime?.writeConfigFile) {
    return;
  }

  const queue = (getEnsureDynamicAgentWriteQueue() || Promise.resolve())
    .then(async () => {
      const openclawConfig = getOpenclawConfig();
      if (!openclawConfig || typeof openclawConfig !== "object") {
        return;
      }

      // Upsert into in-memory config so the running gateway sees it immediately.
      const defaultsChanged = ensureSharedSkillsSandboxDefaults(openclawConfig);
      const agentEntryChanged = upsertAgentIdOnlyEntry(openclawConfig, normalizedId, baseAgentId);
      const toolAllowlistChanged = ensureWeComMcpToolAllowlist(openclawConfig, normalizedId);
      const workspaceBindChanged = ensureAgentWorkspaceSandboxBind(openclawConfig, normalizedId);
      const exportsBindChanged = ensureAgentExportsSandboxBind(openclawConfig, normalizedId);
      const importsBindChanged = ensureAgentImportsSandboxBind(openclawConfig, normalizedId);
      const skillsBindChanged = ensureAgentSkillsSandboxBind(openclawConfig, normalizedId);
      const changed = defaultsChanged || agentEntryChanged || toolAllowlistChanged || workspaceBindChanged || exportsBindChanged || importsBindChanged || skillsBindChanged;
      if (defaultsChanged) {
        logger.info("WeCom: sandbox defaults reconciled for dynamic agent isolation", { agentId: normalizedId });
      }
      if (agentEntryChanged) {
        logger.info("WeCom: dynamic agent added to in-memory agents.list", { agentId: normalizedId });
      }
      if (toolAllowlistChanged) {
        logger.info("WeCom: dynamic agent tool allowlist reconciled", { agentId: normalizedId });
      }
      if (workspaceBindChanged) {
        logger.info("WeCom: dynamic agent workspace config reconciled", { agentId: normalizedId });
      }
      if (exportsBindChanged) {
        logger.info("WeCom: dynamic agent exports bind reconciled", { agentId: normalizedId });
      }
      if (importsBindChanged) {
        logger.info("WeCom: dynamic agent imports bind reconciled", { agentId: normalizedId });
      }
      if (skillsBindChanged) {
        logger.info("WeCom: dynamic agent skills config reconciled", { agentId: normalizedId });
      }
      if (changed) {

        // Persist to disk so `openclaw agents list` (separate process) can see
        // the dynamic agent and it survives gateway restarts.
        // Safety check: refuse to write if critical config sections are missing,
        // which would indicate the in-memory snapshot is incomplete and writing
        // it would destroy the user's configuration (#136).
        const hasChannels = openclawConfig.channels && typeof openclawConfig.channels === "object";
        if (!hasChannels) {
          logger.warn("WeCom: skipping config write — in-memory config is missing 'channels' section", {
            agentId: normalizedId,
            keys: Object.keys(openclawConfig),
          });
        } else {
          try {
            await configRuntime.writeConfigFile(openclawConfig);
            logger.info("WeCom: dynamic agent persisted to config file", { agentId: normalizedId });
          } catch (writeErr) {
            logger.warn("WeCom: failed to persist dynamic agent to config file", {
              agentId: normalizedId,
              error: writeErr?.message || String(writeErr),
            });
          }
        }
      }
      
      // Always attempt seeding so recreated/cleaned dynamic agents can recover
      // template files.
      seedAgentWorkspace(normalizedId, openclawConfig, templateDir);

      getEnsuredDynamicAgentIds().add(normalizedId);
    })
    .catch((err) => {
      logger.warn("WeCom: failed to sync dynamic agent into agents.list", {
        agentId: normalizedId,
        error: err?.message || String(err),
      });
    });

  setEnsureDynamicAgentWriteQueue(queue);
  await queue;
}
