import assert from "node:assert/strict";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendSchedulerFastPathTurn } from "../wecom/scheduler-fast-path-transcript.js";

// 固定消息时间用于验证 transcript 内外两层时间字段。
const NOW = Date.parse("2026-08-02T00:00:00.000Z");
// 固定会话键用于验证所有读写都归属当前路由。
const SESSION_KEY = "agent:wecom-dm-00252:wecom:dm:00252";
// 固定 Agent 路由禁止从 ctx 或文本中覆盖。
const ROUTE = {
  agentId: "wecom-dm-00252",
  sessionKey: SESSION_KEY,
};
// 固定入站上下文用于验证 session meta 先被记录。
const CTX_PAYLOAD = {
  From: "wecom:00252",
  To: "wecom:user:00252",
  SessionKey: SESSION_KEY,
};

/**
 * 读取 JSONL 中的有效事件。
 * 依赖测试创建的 transcript 文件；空行会被忽略。
 */
async function readJsonLines(filePath) {
  // 文件文本用于还原 SDK 实际写入的 header 和消息事件。
  const content = await readFile(filePath, "utf8");
  return content
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("appendSchedulerFastPathTurn appends to an existing session in parent order", async (context) => {
  // 临时会话目录隔离真实 OpenClaw 数据。
  const sessionsDir = await mkdtemp(path.join(os.tmpdir(), "wecom-fast-path-existing-"));
  context.after(async () => await rm(sessionsDir, { recursive: true, force: true }));
  // 会话 store 路径模拟当前 Agent 的 sessions.json。
  const storePath = path.join(sessionsDir, "sessions.json");
  // 既有会话 ID 用于证明不会错误创建新会话。
  const sessionId = "existing-session-id";
  await writeFile(
    storePath,
    JSON.stringify({
      [SESSION_KEY]: {
        sessionId,
        updatedAt: NOW,
      },
    }),
    "utf8",
  );

  // session meta 调用记录用于验证其发生在 transcript 写入前。
  const metaCalls = [];
  // transcript 更新记录用于验证每次 append 后都发出通知。
  const updates = [];
  // core 桩只记录当前会话元数据，不改写测试 store。
  const core = {
    session: {
      recordSessionMetaFromInbound: async (payload) => {
        metaCalls.push(payload);
        return { sessionId };
      },
    },
  };

  // 返回结果暴露实际 session 文件和两条消息 ID 供关联断言。
  const result = await appendSchedulerFastPathTurn(
    {
      core,
      config: {},
      route: ROUTE,
      ctxPayload: CTX_PAYLOAD,
      storePath,
      userText: "今天9点10分提醒我开会",
      assistantText: "已设置：2026-08-02 09:10 向你发送“开会”",
      now: NOW,
    },
    {
      emitSessionTranscriptUpdate: (update) => updates.push(update),
    },
  );

  assert.equal(result.sessionId, sessionId);
  assert.deepEqual(metaCalls, [{
    storePath,
    sessionKey: SESSION_KEY,
    ctx: CTX_PAYLOAD,
  }]);

  // 消息事件用于验证 user/assistant 顺序和 parentId 链。
  const events = await readJsonLines(result.sessionFile);
  const messages = events.filter((entry) => entry.type === "message");
  assert.equal(messages.length, 2);
  assert.equal(messages[0].id, result.userMessageId);
  assert.equal(messages[0].parentId, null);
  assert.equal(messages[0].message.role, "user");
  assert.equal(messages[0].message.content, "今天9点10分提醒我开会");
  assert.equal(messages[0].message.timestamp, NOW);
  assert.equal(messages[1].id, result.assistantMessageId);
  assert.equal(messages[1].parentId, messages[0].id);
  assert.equal(messages[1].message.role, "assistant");
  assert.deepEqual(messages[1].message.content, [{
    type: "text",
    text: "已设置：2026-08-02 09:10 向你发送“开会”",
  }]);
  assert.equal(messages[1].message.model, "wecom-scheduler-fast-path");

  assert.equal(updates.length, 2);
  assert.deepEqual(updates.map((update) => update.messageId), [
    result.userMessageId,
    result.assistantMessageId,
  ]);
  assert.ok(updates.every((update) => update.sessionFile === result.sessionFile));
  assert.ok(updates.every((update) => update.sessionKey === SESSION_KEY));
  assert.deepEqual(updates.map((update) => update.message.role), ["user", "assistant"]);
});

test("appendSchedulerFastPathTurn creates the first routed session through SDK storage", async (context) => {
  // 临时会话目录隔离首次会话持久化。
  const sessionsDir = await mkdtemp(path.join(os.tmpdir(), "wecom-fast-path-first-"));
  context.after(async () => await rm(sessionsDir, { recursive: true, force: true }));
  // 空 store 用于模拟该用户第一次进入当前 Agent。
  const storePath = path.join(sessionsDir, "sessions.json");
  await writeFile(storePath, "{}", "utf8");

  // meta 记录次数用于确认首次会话也先调用 OpenClaw core。
  let metaCount = 0;
  // core 桩保留空 store，让被测函数通过 SDK 创建会话条目。
  const core = {
    session: {
      recordSessionMetaFromInbound: async () => {
        metaCount += 1;
        return null;
      },
    },
  };

  // 首次会话结果用于验证新 ID、文件和 store 归属一致。
  const result = await appendSchedulerFastPathTurn({
    core,
    config: {},
    route: ROUTE,
    ctxPayload: CTX_PAYLOAD,
    storePath,
    userText: "明天上午10点向我问好",
    assistantText: "已设置：2026-08-03 10:00 向你发送“问好”",
    now: NOW,
  });
  // SDK 更新后的 store 必须只在当前 sessionKey 下登记当前 Agent 会话。
  const persistedStore = JSON.parse(await readFile(storePath, "utf8"));

  assert.equal(metaCount, 1);
  assert.match(result.sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(persistedStore[SESSION_KEY].sessionId, result.sessionId);
  assert.equal(path.dirname(result.sessionFile), sessionsDir);
  assert.equal(persistedStore[SESSION_KEY].sessionFile, result.sessionFile);

  // 生产模块不得绕过 SDK 直接写 JSONL。
  const source = await readFile(
    new URL("../wecom/scheduler-fast-path-transcript.js", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /\b(?:writeFile|appendFile)\b/);
});
