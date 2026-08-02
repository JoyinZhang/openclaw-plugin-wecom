import { logger } from "../logger.js";
import { resolveAccount } from "./accounts.js";
import { wecomChannelPlugin } from "./channel-plugin.js";
import { runSchedulerSandboxJob } from "./sandbox-job-runner.js";
import { runSchedulerTick } from "./scheduler-tick.js";
import { getWsClient } from "./ws-state.js";

// Gateway 内调度轮询间隔，兼顾分钟级触发精度和目录扫描开销。
const SCHEDULER_TICK_INTERVAL_MS = 30_000;

/**
 * 规范化任务账号标识。
 * 依赖任务持久化字段；空值按 OpenClaw 默认账号处理。
 */
function resolveJobAccountId(job) {
  return typeof job?.accountId === "string" && job.accountId.trim()
    ? job.accountId.trim()
    : "default";
}

/**
 * 判断任务是否具备可用的企微发送通道。
 * 优先复用 Gateway 内已认证 WebSocket；配置了 Agent API 的账号仍允许原有回退链路。
 */
function hasReadyDeliveryChannel(config, job) {
  const accountId = resolveJobAccountId(job);
  if (getWsClient(accountId)?.isConnected) {
    return true;
  }
  return Boolean(resolveAccount(config, accountId)?.agentCredentials);
}

/**
 * 将未知异常格式化为日志文本。
 * 依赖 Error.message；非 Error 值保持可诊断的字符串形式。
 */
function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 创建运行于 OpenClaw Gateway 生命周期内的企微调度服务。
 * 依赖插件 API 配置、企微 channel outbound 和 sandbox runner；注册后由 Gateway 调用 start/stop。
 */
export function createWecomSchedulerService(api) {
  // 当前服务持有的轮询定时器。
  let schedulerTimer = null;
  // 当前正在执行的 Tick Promise，用于避免同进程内重叠扫描。
  let activeTick = null;

  /** 执行一次非重叠调度扫描，并返回扫描摘要。 */
  const tick = async () => {
    if (activeTick) {
      return await activeTick;
    }

    activeTick = runSchedulerTick({
      config: api.config,
      canRunJob: (job) => hasReadyDeliveryChannel(api.config, job),
      runJob: ({ job, paths, config }) =>
        runSchedulerSandboxJob({ config, job, paths }),
      sendText: wecomChannelPlugin.outbound.sendText,
      sendMedia: wecomChannelPlugin.outbound.sendMedia,
    });

    try {
      const summary = await activeTick;
      if (summary.jobsRun > 0) {
        logger.info("WeCom scheduler: Gateway tick completed", summary);
      }
      return summary;
    } finally {
      activeTick = null;
    }
  };

  /** 执行 Tick 并隔离异常，防止一次扫描失败终止后续轮询。 */
  const tickSafely = async (phase) => {
    try {
      return await tick();
    } catch (error) {
      logger.warn(`WeCom scheduler: ${phase} Gateway tick failed`, {
        error: formatError(error),
      });
      return null;
    }
  };

  return {
    id: "wecom-scheduler",
    /** Gateway 启动时立即扫描一次，随后按固定间隔继续扫描。 */
    start: async () => {
      await tickSafely("initial");
      schedulerTimer = setInterval(() => {
        void tickSafely("scheduled");
      }, SCHEDULER_TICK_INTERVAL_MS);
      schedulerTimer.unref?.();
    },
    /** Gateway 停止时释放轮询定时器；已开始的 Tick 由任务锁保护完成。 */
    stop: async () => {
      if (schedulerTimer) {
        clearInterval(schedulerTimer);
        schedulerTimer = null;
      }
    },
  };
}
