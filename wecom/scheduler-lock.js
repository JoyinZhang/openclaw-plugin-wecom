import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

// 生产服务器的 util-linux flock 路径，用内核锁避免 stale 文件与 ABA 竞态。
const FLOCK_BIN = "/usr/bin/flock";
// flock 未取得非阻塞锁时使用的专用退出码。
const FLOCK_BUSY_EXIT_CODE = 75;
// 子进程成功取得锁后输出的固定握手标记。
const LOCK_ACQUIRED_MARKER = "openclaw-lock-acquired\n";
// 固定 shell 仅负责握手并通过 stdin 保持存活，不拼接任何任务输入。
const LOCK_HOLDER_COMMAND = `printf '${LOCK_ACQUIRED_MARKER}'; cat >/dev/null`;
// 获取锁握手最长等待时间，防止系统工具异常时挂住 Gateway。
const LOCK_START_TIMEOUT_MS = 5000;

/**
 * 读取 Linux 进程启动时钟值。
 * 依赖 /proc/<pid>/stat 第 22 字段；用于区分 PID 被系统复用后的不同进程。
 */
async function readProcessStartTime(pid) {
  const raw = await readFile(`/proc/${pid}/stat`, "utf8");
  const commandEnd = raw.lastIndexOf(")");
  if (commandEnd < 0) {
    throw new Error(`cannot parse process identity for pid ${pid}`);
  }
  const fieldsFromState = raw.slice(commandEnd + 2).trim().split(/\s+/);
  const startTime = fieldsFromState[19];
  if (!startTime) {
    throw new Error(`process identity is missing start time for pid ${pid}`);
  }
  return startTime;
}

/**
 * 非阻塞获取指定路径的 Linux 内核文件锁。
 * 依赖 /usr/bin/flock、/bin/sh 和 /proc；返回 null 表示其他进程正在持锁。
 */
export async function acquireFileLock(lockPath) {
  await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });

  // 唯一 token 记录本次锁归属，便于审计锁文件中的持有者信息。
  const token = randomUUID();
  // flock 子进程持有内核锁，父进程异常退出时管道关闭并自动释放。
  const holder = spawn(
    FLOCK_BIN,
    ["-n", "-E", String(FLOCK_BUSY_EXIT_CODE), lockPath, "/bin/sh", "-c", LOCK_HOLDER_COMMAND],
    { stdio: ["pipe", "pipe", "pipe"] },
  );

  return await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;

    /** 清理只用于获取阶段的监听器和超时器。 */
    const cleanup = () => {
      clearTimeout(timeout);
      holder.off("error", onError);
      holder.off("exit", onExit);
      holder.stdout.off("data", onStdout);
      holder.stderr.off("data", onStderr);
    };

    /** 获取阶段失败时结束持锁子进程并向调用方返回错误。 */
    const fail = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      holder.kill("SIGKILL");
      reject(error);
    };

    /** 记录系统工具的错误输出，供获取失败时诊断。 */
    const onStderr = (chunk) => {
      stderr += chunk.toString("utf8");
    };

    /** 处理子进程启动失败。 */
    const onError = (error) => {
      fail(error);
    };

    /** 处理未取得锁或握手前异常退出。 */
    const onExit = (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (code === FLOCK_BUSY_EXIT_CODE) {
        resolve(null);
        return;
      }
      reject(
        new Error(
          `flock holder exited before acquisition: code=${String(code)} signal=${String(signal)} ${stderr.trim()}`,
        ),
      );
    };

    /** 收到完整握手后写入锁归属元数据并返回持有者。 */
    const onStdout = (chunk) => {
      if (settled) {
        return;
      }
      stdout += chunk.toString("utf8");
      if (!stdout.includes(LOCK_ACQUIRED_MARKER)) {
        return;
      }
      settled = true;
      cleanup();
      void (async () => {
        try {
          const processStartTime = await readProcessStartTime(holder.pid);
          await writeFile(
            lockPath,
            `${JSON.stringify({
              token,
              pid: holder.pid,
              processStartTime,
              ownerPid: process.pid,
              acquiredAt: new Date().toISOString(),
            }, null, 2)}\n`,
            "utf8",
          );
          resolve({ holder, lockPath, token });
        } catch (error) {
          holder.kill("SIGKILL");
          reject(error);
        }
      })();
    };

    // 获取阶段的超时器只覆盖 flock 握手，不限制任务实际执行时长。
    const timeout = setTimeout(() => {
      fail(new Error(`timed out acquiring kernel lock: ${lockPath}`));
    }, LOCK_START_TIMEOUT_MS);
    timeout.unref();

    holder.on("error", onError);
    holder.on("exit", onExit);
    holder.stdout.on("data", onStdout);
    holder.stderr.on("data", onStderr);
  });
}

/**
 * 释放当前调用方取得的内核锁。
 * 依赖 acquireFileLock 返回的 holder；只结束该子进程，不删除或覆盖锁路径。
 */
export async function releaseFileLock(lock) {
  if (!lock?.holder || lock.holder.exitCode !== null || lock.holder.signalCode !== null) {
    return;
  }
  // exit Promise 必须在关闭 stdin 前注册，避免遗漏快速退出事件。
  const exited = new Promise((resolve) => lock.holder.once("exit", resolve));
  lock.holder.stdin.end();
  await exited;
}
