import assert from "node:assert/strict";
import test from "node:test";
import {
  isSchedulerFastPathEnabled,
  parseOneTimeReminder,
  tryHandleSchedulerFastPath,
} from "../wecom/scheduler-fast-path.js";

// 固定测试时钟为上海时间 2026-08-02 08:00。
const NOW = new Date("2026-08-02T00:00:00.000Z");
// 金丝雀用户启用的最小账号配置。
const ENABLED_ACCOUNT_CONFIG = {
  schedulerFastPath: { enabled: true, allowUsers: ["00252"] },
};

test("parseOneTimeReminder parses strict Chinese one-time reminders", () => {
  // 今天的明确时间用于验证上海时区换算。
  const today = parseOneTimeReminder("今天9点10分提醒我开会", { now: NOW });
  assert.deepEqual(today, {
    status: "matched",
    runAt: "2026-08-02T01:10:00.000Z",
    message: "开会",
  });

  // 明天上午用于验证主动消息语法与内容提取。
  const tomorrow = parseOneTimeReminder("明天上午10点向我问好", { now: NOW });
  assert.deepEqual(tomorrow, {
    status: "matched",
    runAt: "2026-08-03T02:00:00.000Z",
    message: "问好",
  });

  // 完整年月日用于验证绝对日期解析。
  const absolute = parseOneTimeReminder("2026年8月3日15点通知我复盘", { now: NOW });
  assert.deepEqual(absolute, {
    status: "matched",
    runAt: "2026-08-03T07:00:00.000Z",
    message: "复盘",
  });

  // 月日表达用于验证当前年份内的显式日期。
  const monthDay = parseOneTimeReminder("8月3日15点给我发送日报", { now: NOW });
  assert.deepEqual(monthDay, {
    status: "matched",
    runAt: "2026-08-03T07:00:00.000Z",
    message: "日报",
  });
});

test("parseOneTimeReminder rejects ambiguous, unsafe, or unsupported requests", () => {
  // 所有样例都必须回退 Agent，禁止快速路径猜测或扩展能力。
  const rejectedTexts = [
    "2026年8月1日9点提醒我开会",
    "2027年8月4日9点提醒我开会",
    "9点提醒我开会",
    "今天和明天9点提醒我开会",
    "今天9点提醒我",
    "每天9点提醒我开会",
    "每周一9点提醒我开会",
    "每月1日9点提醒我开会",
    "工作日9点提醒我开会",
    "明天9点循环提醒我开会",
    "明天9点重复提醒我开会",
    "明天9点执行脚本",
    "明天9点运行命令",
    "明天9点执行 shell",
    "明天9点运行 bash",
    "明天9点运行 python",
  ];

  for (const text of rejectedTexts) {
    assert.equal(parseOneTimeReminder(text, { now: NOW }).status, "not_matched", text);
  }
});

test("isSchedulerFastPathEnabled requires an explicit enabled user", () => {
  assert.equal(isSchedulerFastPathEnabled(ENABLED_ACCOUNT_CONFIG, "00252"), true);
  assert.equal(isSchedulerFastPathEnabled(ENABLED_ACCOUNT_CONFIG, "00999"), false);
  assert.equal(
    isSchedulerFastPathEnabled(
      { schedulerFastPath: { enabled: true, allowUsers: ["*"] } },
      "00999",
    ),
    true,
  );
  assert.equal(
    isSchedulerFastPathEnabled(
      { schedulerFastPath: { enabled: true, allowUsers: [] } },
      "00252",
    ),
    false,
  );
  assert.equal(
    isSchedulerFastPathEnabled(
      { schedulerFastPath: { enabled: false, allowUsers: ["00252"] } },
      "00252",
    ),
    false,
  );
});

test("tryHandleSchedulerFastPath creates, confirms, and appends in order", async () => {
  // 调用顺序用于保证可见确认不被 transcript 持久化阻塞。
  const calls = [];
  // 性能节点用于验证快速路径的可观测性顺序。
  const perfNodes = [];
  // 模拟任务存储返回的持久化任务。
  const storedJob = { jobId: "stored-job", agentId: "wecom-dm-00252" };
  // 非敏感顶层配置用于验证归属透传。
  const config = { channels: { wecom: { schedulerRoot: "/tmp/scheduler" } } };

  // 快速路径输入固定为允许用户的纯文本私聊。
  const input = {
    accountConfig: ENABLED_ACCOUNT_CONFIG,
    config,
    senderId: "00252",
    accountId: "default",
    agentId: "wecom-dm-00252",
    text: "今天9点10分提醒我开会",
    now: NOW,
    isGroupChat: false,
    mediaCount: 0,
    sendReply: async (replyText) => {
      calls.push(["reply", replyText]);
    },
    appendTranscript: async (replyText) => {
      calls.push(["transcript", replyText]);
    },
    logPerf: (node) => {
      perfNodes.push(node);
    },
  };
  // 可替换依赖用于截获任务创建参数。
  const dependencies = {
    createJob: async (jobInput, context) => {
      calls.push(["create", jobInput, context]);
      return storedJob;
    },
  };

  // 编排结果用于验证任务和固定确认文本。
  const result = await tryHandleSchedulerFastPath(input, dependencies);

  assert.equal(result.status, "handled");
  assert.equal(result.job, storedJob);
  assert.equal(result.replyText, "已设置：2026-08-02 09:10 向你发送“开会”");
  assert.deepEqual(calls.map(([name]) => name), ["create", "reply", "transcript"]);
  assert.match(calls[0][1].jobId, /^wecom-reminder-202608020910-[a-z0-9]{8}$/);
  assert.deepEqual(calls[0][1], {
    jobId: calls[0][1].jobId,
    runAt: "2026-08-02T01:10:00.000Z",
    message: "开会",
    timezone: "Asia/Shanghai",
    notifyOn: ["failure"],
  });
  assert.deepEqual(calls[0][2], {
    agentId: "wecom-dm-00252",
    accountId: "default",
    config,
    now: NOW,
  });
  assert.deepEqual(perfNodes, ["fast_path_matched", "job_created", "reply_sent"]);
});

test("tryHandleSchedulerFastPath falls back without side effects when ineligible", async () => {
  // 创建次数用于证明不合格消息没有写入任务。
  let createCount = 0;
  // 统一依赖用于检测任何意外创建。
  const dependencies = {
    createJob: async () => {
      createCount += 1;
    },
  };
  // 不合格输入覆盖群聊、附件、关闭和非白名单用户。
  const inputs = [
    { isGroupChat: true, mediaCount: 0, accountConfig: ENABLED_ACCOUNT_CONFIG },
    { isGroupChat: false, mediaCount: 1, accountConfig: ENABLED_ACCOUNT_CONFIG },
    {
      isGroupChat: false,
      mediaCount: 0,
      accountConfig: { schedulerFastPath: { enabled: false, allowUsers: ["00252"] } },
    },
    {
      isGroupChat: false,
      mediaCount: 0,
      accountConfig: { schedulerFastPath: { enabled: true, allowUsers: ["00999"] } },
    },
  ];

  for (const partialInput of inputs) {
    // 基础输入提供除被测准入条件外的有效字段。
    const result = await tryHandleSchedulerFastPath(
      {
        senderId: "00252",
        accountId: "default",
        agentId: "wecom-dm-00252",
        text: "今天9点10分提醒我开会",
        now: NOW,
        sendReply: async () => {},
        appendTranscript: async () => {},
        logPerf: () => {},
        ...partialInput,
      },
      dependencies,
    );
    assert.equal(result.status, "not_matched");
  }
  assert.equal(createCount, 0);
});

test("tryHandleSchedulerFastPath handles creation errors without Agent fallback", async () => {
  // 回复列表用于验证只发送一次确定性失败提示。
  const replies = [];
  // transcript 次数用于验证失败任务不会写入伪造成功记录。
  let transcriptCount = 0;
  // 创建异常用于验证返回的错误保留原始原因。
  const createError = new Error("store unavailable");

  // 失败结果用于断言 handled_error 阻止 Agent 重试。
  const result = await tryHandleSchedulerFastPath(
    {
      accountConfig: ENABLED_ACCOUNT_CONFIG,
      senderId: "00252",
      accountId: "default",
      agentId: "wecom-dm-00252",
      text: "今天9点10分提醒我开会",
      now: NOW,
      isGroupChat: false,
      mediaCount: 0,
      sendReply: async (replyText) => replies.push(replyText),
      appendTranscript: async () => {
        transcriptCount += 1;
      },
      logPerf: () => {},
    },
    {
      createJob: async () => {
        throw createError;
      },
    },
  );

  assert.equal(result.status, "handled_error");
  assert.equal(result.error, createError);
  assert.deepEqual(replies, ["定时任务创建失败，请稍后重试"]);
  assert.equal(transcriptCount, 0);
});

test("tryHandleSchedulerFastPath keeps a created job when confirmation fails", async () => {
  // 创建次数用于验证回复失败时不会重建任务。
  let createCount = 0;
  // transcript 次数用于验证未送达确认不会写入成功回复。
  let transcriptCount = 0;
  // 已创建任务用于验证失败结果仍然保留落盘事实。
  const storedJob = { jobId: "stored-job" };

  // 失败结果用于断言回复异常不会回退 Agent。
  const result = await tryHandleSchedulerFastPath(
    {
      accountConfig: ENABLED_ACCOUNT_CONFIG,
      senderId: "00252",
      accountId: "default",
      agentId: "wecom-dm-00252",
      text: "今天9点10分提醒我开会",
      now: NOW,
      isGroupChat: false,
      mediaCount: 0,
      sendReply: async () => {
        throw new Error("socket unavailable");
      },
      appendTranscript: async () => {
        transcriptCount += 1;
      },
      logPerf: () => {},
    },
    {
      createJob: async () => {
        createCount += 1;
        return storedJob;
      },
    },
  );

  assert.equal(result.status, "handled_error");
  assert.equal(result.job, storedJob);
  assert.equal(createCount, 1);
  assert.equal(transcriptCount, 0);
});

test("tryHandleSchedulerFastPath ignores transcript errors after confirmation", async () => {
  // 日志记录用于验证 transcript 失败被观察但不改变用户结果。
  const errors = [];
  // 已创建任务用于验证最终仍返回成功。
  const storedJob = { jobId: "stored-job" };

  // 成功结果用于断言 transcript 只是旁路持久化。
  const result = await tryHandleSchedulerFastPath(
    {
      accountConfig: ENABLED_ACCOUNT_CONFIG,
      senderId: "00252",
      accountId: "default",
      agentId: "wecom-dm-00252",
      text: "今天9点10分提醒我开会",
      now: NOW,
      isGroupChat: false,
      mediaCount: 0,
      sendReply: async () => {},
      appendTranscript: async () => {
        throw new Error("transcript unavailable");
      },
      logPerf: () => {},
    },
    {
      createJob: async () => storedJob,
      logger: {
        error: (message, metadata) => errors.push([message, metadata]),
      },
    },
  );

  assert.equal(result.status, "handled");
  assert.equal(result.job, storedJob);
  assert.equal(errors.length, 1);
  assert.equal(JSON.stringify(errors).includes("token"), false);
});
