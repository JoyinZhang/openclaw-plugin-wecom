import { randomUUID } from "node:crypto";
import { zh } from "chrono-node";
import { logger as defaultLogger } from "../logger.js";
import { createJob as createSchedulerJob } from "./scheduler-store.js";

// 快速路径统一按上海时区解释和展示用户时间。
const TIME_ZONE = "Asia/Shanghai";
// chrono-node 使用分钟偏移量解释上海本地时间。
const SHANGHAI_OFFSET_MINUTES = 480;
// 快速路径只接受未来一年内的一次性任务。
const MAX_FUTURE_MS = 366 * 24 * 60 * 60 * 1000;
// 显式日期表达用于阻止 chrono 猜测缺失日期。
const EXPLICIT_DATE_PATTERN = /(?:今天|明天|后天|\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}月\d{1,2}日)/;
// 提醒意图用于区分普通时间陈述与创建任务请求。
const REMINDER_INTENT_PATTERN = /(?:提醒|通知|叫我|向我|给我发|给我发送)/;
// 循环和命令表达超出确定性快速路径的权限范围。
const REJECTED_SEMANTICS_PATTERN = /(?:每天|每周|每月|工作日|循环|重复|执行脚本|运行命令|shell|bash|python)/i;
// 固定语法词会在移除时间后从用户原文中剥离。
const FIXED_SYNTAX_PATTERN = /(?:请|麻烦|提醒我|提醒|通知我|通知|叫我|向我|给我发送|给我发|一下|到时候|到时|届时)/g;
// 创建失败时使用固定回复，避免模型重试造成重复任务。
const CREATE_FAILURE_REPLY = "定时任务创建失败，请稍后重试";

/**
 * 构造无副作用的未命中结果。
 * 依赖调用方提供可观测原因；使用方只按 status 决定是否回退 Agent。
 */
function notMatched(reason) {
  return { status: "not_matched", reason };
}

/**
 * 清理时间和固定提醒语法，提取实际要发送的内容。
 * 依赖 chrono 结果中的原文位置；返回空字符串时必须回退 Agent。
 */
function extractReminderMessage(text, result) {
  // 时间片段前后的原文用于保留用户真正输入的消息内容。
  const withoutTime = `${text.slice(0, result.index)} ${text.slice(result.index + result.text.length)}`;
  // 去除固定句式后只允许非空正文进入 scheduler。
  const message = withoutTime
    .replace(FIXED_SYNTAX_PATTERN, " ")
    .replace(/^[\s，,。.!！:：;；“”"'‘’]+|[\s，,。.!！:：;；“”"'‘’]+$/g, "")
    .trim();
  return message;
}

/**
 * 把 ISO 时间转换为上海本地的紧凑数字片段。
 * 依赖固定 UTC+8 偏移；用于生成不超过 64 字符的任务 ID。
 */
function formatShanghaiCompact(runAt) {
  // 偏移后的 Date 通过 UTC getter 读取即可得到上海本地字段。
  const shifted = new Date(new Date(runAt).getTime() + SHANGHAI_OFFSET_MINUTES * 60 * 1000);
  // 两位补零函数保证任务 ID 的时间字段宽度稳定。
  const pad = (value) => String(value).padStart(2, "0");
  return [
    shifted.getUTCFullYear(),
    pad(shifted.getUTCMonth() + 1),
    pad(shifted.getUTCDate()),
    pad(shifted.getUTCHours()),
    pad(shifted.getUTCMinutes()),
  ].join("");
}

/**
 * 把 ISO 时间格式化为用户可读的上海本地时间。
 * 依赖固定 UTC+8 偏移；只用于确定性确认文案。
 */
function formatShanghaiDisplay(runAt) {
  // 紧凑时间包含完整年月日时分，可避免跨日确认产生歧义。
  const compact = formatShanghaiCompact(runAt);
  return `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)} ${compact.slice(8, 10)}:${compact.slice(10, 12)}`;
}

/**
 * 解析高置信的简体中文一次性提醒。
 * 依赖 chrono-node 简体中文解析器和调用方时钟；不补猜日期或循环规则。
 */
export function parseOneTimeReminder(text, { now = new Date() } = {}) {
  // 标准化文本用于拒绝空输入和首尾空白。
  const normalizedText = typeof text === "string" ? text.trim() : "";
  if (!normalizedText) {
    return notMatched("empty_text");
  }
  if (REJECTED_SEMANTICS_PATTERN.test(normalizedText)) {
    return notMatched("unsupported_semantics");
  }
  if (!REMINDER_INTENT_PATTERN.test(normalizedText)) {
    return notMatched("missing_intent");
  }
  if (!EXPLICIT_DATE_PATTERN.test(normalizedText)) {
    return notMatched("missing_explicit_date");
  }

  // 有效当前时间是判断过去和最远执行窗口的唯一基准。
  const referenceNow = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  // chrono 结果必须唯一，避免多时间表达被误创建为一个任务。
  const results = zh.hans.parse(
    normalizedText,
    { instant: referenceNow, timezone: SHANGHAI_OFFSET_MINUTES },
    { forwardDate: false },
  );
  if (results.length !== 1) {
    return notMatched("ambiguous_time");
  }

  // 唯一解析结果仍需包含用户明确写出的小时。
  const [result] = results;
  if (!result.start.isCertain("hour")) {
    return notMatched("missing_explicit_hour");
  }

  // ISO 时间是 scheduler store 接受的稳定跨时区格式。
  const runAt = result.start.date().toISOString();
  // 毫秒差用于严格拒绝过去时间和超过 366 天的任务。
  const futureMs = new Date(runAt).getTime() - referenceNow.getTime();
  if (futureMs <= 0) {
    return notMatched("past_time");
  }
  if (futureMs > MAX_FUTURE_MS) {
    return notMatched("too_far");
  }

  // 提醒正文必须在移除时间和固定句式后仍然非空。
  const message = extractReminderMessage(normalizedText, result);
  if (!message) {
    return notMatched("empty_message");
  }

  return { status: "matched", runAt, message };
}

/**
 * 判断指定企微用户是否显式启用提醒快速路径。
 * 依赖账号合并后的 schedulerFastPath 配置；默认和空名单都关闭。
 */
export function isSchedulerFastPathEnabled(accountConfig, senderId) {
  // 快速路径配置只读取当前账号作用域，不读取用户 Token 或 Skill 配置。
  const fastPathConfig = accountConfig?.schedulerFastPath;
  if (fastPathConfig?.enabled !== true || !Array.isArray(fastPathConfig.allowUsers)) {
    return false;
  }
  // 标准化用户 ID，避免非字符串配置被隐式放行。
  const normalizedSenderId = typeof senderId === "string" ? senderId.trim() : "";
  return Boolean(
    normalizedSenderId
    && fastPathConfig.allowUsers.some(
      (entry) => typeof entry === "string" && (entry.trim() === "*" || entry.trim() === normalizedSenderId),
    ),
  );
}

/**
 * 为一次性提醒生成可校验且不超过 64 字符的任务 ID。
 * 依赖执行时间和随机 UUID；不包含用户 ID、Token 或 Key。
 */
function createReminderJobId(runAt) {
  // UUID 的前八位十六进制字符用于降低同一分钟任务冲突概率。
  const suffix = randomUUID().replaceAll("-", "").slice(0, 8).toLowerCase();
  return `wecom-reminder-${formatShanghaiCompact(runAt)}-${suffix}`;
}

/**
 * 记录快速路径错误且只暴露非敏感归属和错误文本。
 * 依赖可替换 logger；禁止传入完整配置或凭证对象。
 */
function logFastPathError(activeLogger, message, error, input, job) {
  activeLogger.error(message, {
    agentId: input.agentId,
    accountId: input.accountId,
    jobId: job?.jobId,
    error: error instanceof Error ? error.message : String(error),
  });
}

/**
 * 执行企微一次性提醒快速路径。
 * 依赖 scheduler store、当前 WS 回复和 transcript 回调；有副作用后绝不回退模型。
 */
export async function tryHandleSchedulerFastPath(input, dependencies = {}) {
  if (!isSchedulerFastPathEnabled(input?.accountConfig, input?.senderId)) {
    return notMatched("disabled_for_user");
  }
  if (input?.isGroupChat) {
    return notMatched("group_chat");
  }
  if (Number(input?.mediaCount || 0) !== 0) {
    return notMatched("has_media");
  }

  // 调用方时钟同时用于解析和 scheduler store 的未来时间校验。
  const now = input?.now instanceof Date ? input.now : new Date();
  // 严格解析结果决定是否允许绕过完整 Agent。
  const parsed = parseOneTimeReminder(input?.text, { now });
  if (parsed.status !== "matched") {
    return parsed;
  }

  // 可替换依赖仅用于测试，生产默认复用现有 scheduler store。
  const createJob = dependencies.createJob || createSchedulerJob;
  // 可替换日志器便于验证错误分支不会泄露配置。
  const activeLogger = dependencies.logger || defaultLogger;
  // 性能回调沿用 WS 入站消息的耗时起点。
  const logPerf = typeof input?.logPerf === "function" ? input.logPerf : () => {};
  logPerf("fast_path_matched");

  // 任务输入只包含一次性消息所需字段，不允许文本覆盖归属或通知目标。
  const jobInput = {
    jobId: createReminderJobId(parsed.runAt),
    runAt: parsed.runAt,
    message: parsed.message,
    timezone: TIME_ZONE,
    notifyOn: ["failure"],
  };
  // scheduler 上下文的 Agent 和账号只能来自已完成的路由结果。
  const jobContext = {
    agentId: input.agentId,
    accountId: input.accountId,
    config: input.config,
    now,
  };

  // 已持久化任务用于错误分支保留实际副作用。
  let job;
  try {
    job = await createJob(jobInput, jobContext);
    logPerf("job_created");
  } catch (error) {
    logFastPathError(activeLogger, "WeCom scheduler fast path: job creation failed", error, input);
    try {
      await input.sendReply(CREATE_FAILURE_REPLY);
    } catch (replyError) {
      logFastPathError(activeLogger, "WeCom scheduler fast path: failure reply failed", replyError, input);
    }
    return { status: "handled_error", error };
  }

  // 固定确认文本明确展示实际上海执行时间和发送正文。
  const replyText = `已设置：${formatShanghaiDisplay(parsed.runAt)} 向你发送“${parsed.message}”`;
  try {
    await input.sendReply(replyText);
    logPerf("reply_sent");
  } catch (error) {
    logFastPathError(activeLogger, "WeCom scheduler fast path: confirmation reply failed", error, input, job);
    return { status: "handled_error", error, job };
  }

  try {
    await input.appendTranscript(replyText);
  } catch (error) {
    logFastPathError(activeLogger, "WeCom scheduler fast path: transcript append failed", error, input, job);
  }

  return { status: "handled", job, replyText };
}
