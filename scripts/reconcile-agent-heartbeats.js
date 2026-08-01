#!/usr/bin/env node
import {
  chmodSync,
  chownSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import JSON5 from "json5";
import { reconcileAgentHeartbeatConfig } from "../wecom/workspace-template.js";

/** 解析管理员迁移命令参数；仅支持显式配置路径和 dry-run。 */
function parseArgs(argv) {
  const args = { config: null, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--dry-run") {
      args.dryRun = true;
    } else if (argument === "--config") {
      const configPath = argv[index + 1];
      if (!configPath || configPath.startsWith("--")) {
        throw new Error("--config requires a path");
      }
      args.config = configPath;
      index += 1;
    } else if (argument === "--help" || argument === "-h") {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return args;
}

/** 解析 OpenClaw 默认配置路径，依赖标准环境变量。 */
function defaultConfigPath() {
  if (process.env.OPENCLAW_CONFIG_PATH?.trim()) {
    return process.env.OPENCLAW_CONFIG_PATH.trim();
  }
  const stateDir = process.env.OPENCLAW_STATE_DIR?.trim() || join(process.env.HOME || homedir(), ".openclaw");
  return join(stateDir, "openclaw.json");
}

/** 输出迁移命令的管理员用法。 */
function printHelp() {
  console.log("Usage: node scripts/reconcile-agent-heartbeats.js [--config /path/openclaw.json] [--dry-run]");
}

/** 在原配置同目录写临时文件并原子替换，避免部分 JSON 覆盖生产配置。 */
function writeJsonAtomic(filePath, data) {
  // 原配置元数据用于保留凭据文件的权限和属主。
  const sourceStat = statSync(filePath);
  const sourceMode = sourceStat.mode & 0o7777;
  const temporaryPath = join(dirname(filePath), `.openclaw-heartbeat-${process.pid}-${Date.now()}.tmp`);
  try {
    writeFileSync(temporaryPath, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: "utf8",
      mode: sourceMode,
    });
    // 临时文件默认属于当前进程，仅在不同时恢复原属主。
    const temporaryStat = statSync(temporaryPath);
    if (temporaryStat.uid !== sourceStat.uid || temporaryStat.gid !== sourceStat.gid) {
      chownSync(temporaryPath, sourceStat.uid, sourceStat.gid);
    }
    chmodSync(temporaryPath, sourceMode);
    renameSync(temporaryPath, filePath);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}

/** 执行一次精确 heartbeat 迁移；dry-run 不产生文件写入。 */
function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const configPath = resolve(args.config || defaultConfigPath());
  if (!existsSync(configPath)) {
    throw new Error(`Config file not found: ${configPath}`);
  }

  const config = JSON5.parse(readFileSync(configPath, "utf8"));
  if (Object.hasOwn(config, "$include")) {
    throw new Error("$include is not supported by this targeted migration");
  }
  const result = reconcileAgentHeartbeatConfig(config);
  if (result.changed && !args.dryRun) {
    writeJsonAtomic(configPath, config);
  }

  process.stdout.write(`${JSON.stringify({
    ok: true,
    dryRun: args.dryRun,
    ...result,
  }, null, 2)}\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error?.stack || error?.message || String(error)}\n`);
  process.exitCode = 1;
}
