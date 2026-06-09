import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DEFAULT_SANDBOX_IMAGE = "openclaw-sandbox:bookworm-slim";
const DEFAULT_CONTAINER_PREFIX = "openclaw-sbx-";
const DEFAULT_WORKDIR = "/workspace";
const DEFAULT_TMPFS = ["/tmp", "/var/tmp", "/run"];
const DEFAULT_CAP_DROP = ["ALL"];
const DEFAULT_ENV = { LANG: "C.UTF-8" };
const DEFAULT_NETWORK = "none";
const DEFAULT_WORKSPACE_ACCESS = "none";

function normalizeString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeBoolean(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}

function normalizeArray(value, fallback = []) {
  return Array.isArray(value)
    ? value.map((entry) => normalizeString(entry)).filter(Boolean)
    : [...fallback];
}

function normalizeEnv(env, fallback = {}) {
  const out = { ...fallback };
  if (!env || typeof env !== "object" || Array.isArray(env)) {
    return out;
  }
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string" && key.trim()) {
      out[key] = value;
    }
  }
  return out;
}

function getAgentEntry(config, agentId) {
  const normalizedAgentId = normalizeString(agentId).toLowerCase();
  const list = Array.isArray(config?.agents?.list) ? config.agents.list : [];
  return list.find((entry) => normalizeString(entry?.id).toLowerCase() === normalizedAgentId);
}

function mergeDockerConfig(globalDocker = {}, agentDocker = {}) {
  return {
    image: normalizeString(agentDocker.image) || normalizeString(globalDocker.image) || DEFAULT_SANDBOX_IMAGE,
    containerPrefix:
      normalizeString(agentDocker.containerPrefix) ||
      normalizeString(globalDocker.containerPrefix) ||
      DEFAULT_CONTAINER_PREFIX,
    workdir: normalizeString(agentDocker.workdir) || normalizeString(globalDocker.workdir) || DEFAULT_WORKDIR,
    readOnlyRoot: normalizeBoolean(agentDocker.readOnlyRoot, normalizeBoolean(globalDocker.readOnlyRoot, true)),
    tmpfs: normalizeArray(agentDocker.tmpfs, normalizeArray(globalDocker.tmpfs, DEFAULT_TMPFS)),
    network: normalizeString(agentDocker.network) || normalizeString(globalDocker.network) || DEFAULT_NETWORK,
    user: normalizeString(agentDocker.user) || normalizeString(globalDocker.user),
    capDrop: normalizeArray(agentDocker.capDrop, normalizeArray(globalDocker.capDrop, DEFAULT_CAP_DROP)),
    env: normalizeEnv(agentDocker.env, normalizeEnv(globalDocker.env, DEFAULT_ENV)),
    binds: [
      ...normalizeArray(globalDocker.binds),
      ...normalizeArray(agentDocker.binds),
    ],
    pidsLimit:
      typeof agentDocker.pidsLimit === "number"
        ? agentDocker.pidsLimit
        : typeof globalDocker.pidsLimit === "number"
          ? globalDocker.pidsLimit
          : undefined,
    memory: normalizeString(agentDocker.memory) || normalizeString(globalDocker.memory),
    memorySwap: normalizeString(agentDocker.memorySwap) || normalizeString(globalDocker.memorySwap),
    cpus:
      typeof agentDocker.cpus === "number"
        ? agentDocker.cpus
        : typeof globalDocker.cpus === "number"
          ? globalDocker.cpus
          : undefined,
    gpus: normalizeString(agentDocker.gpus) || normalizeString(globalDocker.gpus),
    extraHosts: normalizeArray(agentDocker.extraHosts, normalizeArray(globalDocker.extraHosts)),
    dns: normalizeArray(agentDocker.dns, normalizeArray(globalDocker.dns)),
    seccompProfile: normalizeString(agentDocker.seccompProfile) || normalizeString(globalDocker.seccompProfile),
    apparmorProfile: normalizeString(agentDocker.apparmorProfile) || normalizeString(globalDocker.apparmorProfile),
  };
}

export function resolveSchedulerSandboxConfig({ config, agentId }) {
  const globalSandbox = config?.agents?.defaults?.sandbox ?? {};
  const agentEntry = getAgentEntry(config, agentId);
  const agentSandbox = agentEntry?.sandbox ?? {};

  return {
    workspaceAccess:
      normalizeString(agentSandbox.workspaceAccess) ||
      normalizeString(agentEntry?.workspaceAccess) ||
      normalizeString(globalSandbox.workspaceAccess) ||
      DEFAULT_WORKSPACE_ACCESS,
    docker: mergeDockerConfig(globalSandbox.docker ?? {}, agentSandbox.docker ?? {}),
  };
}

function formatManagedWorkspaceBind({ hostPath, containerPath, readOnly }) {
  return `${hostPath}:${containerPath}:${readOnly ? "ro,z" : "z"}`;
}

function ensureBind(binds, desired) {
  if (!binds.includes(desired)) {
    binds.push(desired);
  }
}

function sanitizeSlug(value, fallback = "job") {
  const normalized = normalizeString(value).toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  const trimmed = normalized.replace(/^-+|-+$/g, "");
  return trimmed || fallback;
}

export function buildSchedulerSandboxDockerRunArgs({
  config,
  agentId,
  jobId,
  entry,
  runtimePaths,
  timeoutSec,
}) {
  const resolved = resolveSchedulerSandboxConfig({ config, agentId });
  const docker = resolved.docker;
  const containerName = `${docker.containerPrefix}job-${sanitizeSlug(agentId, "agent")}-${sanitizeSlug(jobId)}`.slice(0, 63);
  const args = ["run", "--rm", "--name", containerName];

  if (docker.readOnlyRoot) {
    args.push("--read-only");
  }
  for (const tmpfs of docker.tmpfs) {
    args.push("--tmpfs", tmpfs);
  }
  if (docker.network) {
    args.push("--network", docker.network);
  }
  if (docker.user) {
    args.push("--user", docker.user);
  }
  for (const [key, value] of Object.entries(docker.env)) {
    args.push("--env", `${key}=${value}`);
  }
  for (const cap of docker.capDrop) {
    args.push("--cap-drop", cap);
  }
  args.push("--security-opt", "no-new-privileges");
  if (docker.seccompProfile) {
    args.push("--security-opt", `seccomp=${docker.seccompProfile}`);
  }
  if (docker.apparmorProfile) {
    args.push("--security-opt", `apparmor=${docker.apparmorProfile}`);
  }
  for (const entry of docker.dns) {
    args.push("--dns", entry);
  }
  for (const entry of docker.extraHosts) {
    args.push("--add-host", entry);
  }
  if (typeof docker.pidsLimit === "number" && Number.isFinite(docker.pidsLimit) && docker.pidsLimit > 0) {
    args.push("--pids-limit", String(docker.pidsLimit));
  }
  if (docker.memory) {
    args.push("--memory", docker.memory);
  }
  if (docker.memorySwap) {
    args.push("--memory-swap", docker.memorySwap);
  }
  if (typeof docker.cpus === "number" && Number.isFinite(docker.cpus) && docker.cpus > 0) {
    args.push("--cpus", String(docker.cpus));
  }
  if (docker.gpus) {
    args.push("--gpus", docker.gpus);
  }

  args.push("--workdir", docker.workdir);

  args.push(
    "-v",
    formatManagedWorkspaceBind({
      hostPath: runtimePaths.workspaceDir,
      containerPath: docker.workdir,
      readOnly: resolved.workspaceAccess !== "rw",
    }),
  );

  const customBinds = [...docker.binds];
  ensureBind(customBinds, `${runtimePaths.exportsDir}:/workspace/exports:rw`);
  ensureBind(customBinds, `${runtimePaths.importsDir}:/workspace/imports:rw`);
  for (const bind of customBinds) {
    args.push("-v", bind);
  }

  args.push(docker.image, "timeout", String(Math.max(1, Number.parseInt(String(timeoutSec || 600), 10) || 600)), "/bin/sh", entry);
  return args;
}

export async function runSchedulerSandboxJob({ config, job, paths, execFileImpl = execFileAsync }) {
  const args = buildSchedulerSandboxDockerRunArgs({
    config,
    agentId: job.agentId,
    jobId: job.jobId,
    entry: job.entry,
    runtimePaths: paths,
    timeoutSec: job.timeoutSec,
  });

  try {
    const result = await execFileImpl("docker", args, {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    });
    return {
      ok: true,
      exitCode: 0,
      stdout: result?.stdout ?? "",
      stderr: result?.stderr ?? "",
    };
  } catch (error) {
    return {
      ok: false,
      exitCode: Number.isInteger(error?.code) ? error.code : 1,
      stdout: typeof error?.stdout === "string" ? error.stdout : "",
      stderr: typeof error?.stderr === "string" ? error.stderr : "",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export const schedulerRunnerTesting = {
  resolveSchedulerSandboxConfig,
};
