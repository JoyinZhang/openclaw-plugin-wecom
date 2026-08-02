import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  appendSessionTranscriptMessage,
  emitSessionTranscriptUpdate as emitTranscriptUpdate,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  loadSessionStore,
  resolveAndPersistSessionFile,
  resolveSessionStoreEntry,
} from "openclaw/plugin-sdk/session-store-runtime";

/**
 * 把快速提醒的用户输入和确定性回复写入当前 OpenClaw 会话。
 * 依赖 core session 元数据接口及公开 transcript/store SDK；禁止直接写 JSONL。
 */
export async function appendSchedulerFastPathTurn(input, dependencies = {}) {
  // 路由会话键是 transcript 唯一归属来源，并与 OpenClaw store 规范保持一致。
  const sessionKey = String(input?.route?.sessionKey ?? "").trim().toLowerCase();
  if (!sessionKey) {
    throw new Error("scheduler fast path transcript requires route.sessionKey");
  }
  // 路由 Agent ID 决定新会话文件所属目录和身份。
  const agentId = String(input?.route?.agentId ?? "").trim();
  if (!agentId) {
    throw new Error("scheduler fast path transcript requires route.agentId");
  }
  // Store 路径由 OpenClaw 当前 Agent 路由生成，不接受消息文本覆盖。
  const storePath = String(input?.storePath ?? "").trim();
  if (!storePath) {
    throw new Error("scheduler fast path transcript requires storePath");
  }

  await input.core.session.recordSessionMetaFromInbound({
    storePath,
    sessionKey,
    ctx: input.ctxPayload,
  });

  // 强制跳过缓存，避免快速路径附加到刚切换前的旧会话。
  const sessionStore = loadSessionStore(storePath, { skipCache: true });
  // 解析结果兼容 store 中规范键和历史别名。
  const resolved = resolveSessionStoreEntry({ store: sessionStore, sessionKey });
  // 既有会话继续复用，首次会话只生成一个新 UUID。
  const sessionId = resolved.existing?.sessionId || randomUUID();
  // 会话文件必须通过 SDK 解析并同步回 sessions.json。
  const persisted = await resolveAndPersistSessionFile({
    sessionId,
    sessionKey: resolved.normalizedKey,
    sessionStore,
    storePath,
    sessionEntry: resolved.existing,
    agentId,
    sessionsDir: path.dirname(storePath),
  });
  // 目标 SDK 使用 transcriptPath 参数追加，但更新事件仍携带 sessionFile。
  const sessionFile = persisted.sessionFile;
  // 消息时间统一转成 SDK 接受的毫秒时间戳。
  const timestamp = input?.now instanceof Date
    ? input.now.getTime()
    : Number.isFinite(input?.now)
      ? input.now
      : Date.now();
  // 用户消息保留原始文本，使下一轮模型能够看到提醒请求。
  const userMessage = {
    role: "user",
    content: String(input?.userText ?? ""),
    timestamp,
  };
  // 用户追加结果提供 transcript 事件 ID 和脱敏后的最终消息。
  const userAppend = await appendSessionTranscriptMessage({
    transcriptPath: sessionFile,
    sessionId,
    config: input.config,
    message: userMessage,
    now: timestamp,
  });
  // 可替换 emit 仅用于测试，生产使用 OpenClaw 运行时事件总线。
  const emitSessionTranscriptUpdate = dependencies.emitSessionTranscriptUpdate || emitTranscriptUpdate;
  emitSessionTranscriptUpdate({
    sessionFile,
    sessionKey: resolved.normalizedKey,
    message: userAppend.message,
    messageId: userAppend.messageId,
  });

  // 助手消息标记为零 Token 的确定性快速路径输出。
  const assistantMessage = {
    role: "assistant",
    content: [{
      type: "text",
      text: String(input?.assistantText ?? ""),
    }],
    api: "openai-responses",
    provider: "openclaw",
    model: "wecom-scheduler-fast-path",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
      },
    },
    stopReason: "stop",
    timestamp,
  };
  // 串行追加确保 SDK 自动把助手 parentId 指向刚写入的用户消息。
  const assistantAppend = await appendSessionTranscriptMessage({
    transcriptPath: sessionFile,
    sessionId,
    config: input.config,
    message: assistantMessage,
    now: timestamp,
  });
  emitSessionTranscriptUpdate({
    sessionFile,
    sessionKey: resolved.normalizedKey,
    message: assistantAppend.message,
    messageId: assistantAppend.messageId,
  });

  return {
    sessionId,
    sessionFile,
    userMessageId: userAppend.messageId,
    assistantMessageId: assistantAppend.messageId,
  };
}
