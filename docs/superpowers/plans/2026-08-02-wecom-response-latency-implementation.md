# 企微回复延迟优化实施计划

> **执行要求：** 实施本计划时使用 superpowers:executing-plans；每个功能改动遵循 superpowers:test-driven-development；声明完成前使用 superpowers:verification-before-completion。

**目标：** 在不改变用户会话、Skill 可见性和个人 Token/Key 隔离边界的前提下，将明确的一次性企微私聊提醒确认 P95 降到 3 秒以内，并把普通文本首段回复 P95 控制在 8 秒以内。

**架构：** 保留 Gateway 内 scheduler 和现有动态 Agent 路由。将 OpenClaw `2026.7.1-2` 作为独立运行时安装并完成兼容验证，在企微 WS 入站链路的媒体校验后、思考占位前增加严格的一次性提醒快速路径。快速路径只使用 `route.agentId` 调用 `scheduler-store.createJob()`，先发确定性确认，再用 OpenClaw transcript SDK 持久化用户和助手消息；不匹配输入继续走原 Agent。

**技术栈：** Node.js 22、ESM、node:test、chrono-node 2.10.1、OpenClaw plugin SDK 2026.7.1-2、企微 WebSocket、现有文件锁 scheduler store。

## 前置事实

- 插件仓库：`/data/hyk-openclaw/openclaw-plugin-wecom`
- 分支：`feat/sandbox-scheduler-wecom`
- 设计基线提交：`98a3fa5`
- 当前 Gateway：OpenClaw `2026.5.19`，入口 `/data/hyk-openclaw/openclaw/dist/index.js`
- 目标 OpenClaw：npm `2026.7.1-2`
- 当前 OpenClaw 源码目录只有 5 个跟踪文件，其余源码均为未跟踪文件。禁止在该目录原地 update、clean、reset 或覆盖安装。
- 新运行时安装到 `/data/hyk-openclaw/releases/openclaw-2026.7.1-2`，通过独立 systemd override 切换，旧入口保持不动。
- 金丝雀 Agent 为 `wecom-dm-00252`，当前在 `agents.list[5]`；修改前必须再次确认该下标的 id。
- 当前活动 session ID 为 `41aa8656-81f4-4efb-a08a-ce84c30c1ce6`，store 为 `/root/.openclaw/agents/wecom-dm-00252/sessions/sessions.json`。
- 共享 Skill、私有 Skill、workspace、sandbox、用户密钥目录和企微 allow list 不在本次修改范围内。
- 新增类、方法、变量和常量按项目要求写中文注释。
- 所有提交只保留在本地分支，未经明确确认不得 push。

## 验收标准

- `npm test` 全部通过。
- `/workspace/skills/repurchase-summary-auto` 的 `python3 tests/test_private_skill_regressions.py` 通过。
- OpenClaw `2026.7.1-2` 能加载插件，配置校验、Gateway health、企微 WS 认证和 scheduler service 正常。
- `00252` 的 5 条明确一次性提醒全部创建并实际送达，确认回复 P95 不高于 3 秒。
- 20 条普通短对话首段可见回复 P95 不高于 8 秒，目标 5 秒。
- 5 条歧义或循环提醒全部回退 Agent，零误创建。
- 快速路径任务的 `agentId` 只能取 `route.agentId`；通知目标仍由 runner 解析为 `wecom:user:00252`。
- 压缩后可引用最近 6 轮信息和不透明标识符，`compactionCount` 至少增加 1。

---

## Task 1：锁定最新 SDK 和时间解析依赖

**文件：**

- 修改：`package.json`
- 修改：`package-lock.json`
- 新增：`tests/openclaw-sdk-compat.test.js`

- [ ] 先写测试，动态导入并断言以下函数存在：

~~~js
const agentHarness = await import("openclaw/plugin-sdk/agent-harness-runtime");
const sessionStore = await import("openclaw/plugin-sdk/session-store-runtime");

assert.equal(typeof agentHarness.appendSessionTranscriptMessage, "function");
assert.equal(typeof agentHarness.emitSessionTranscriptUpdate, "function");
assert.equal(typeof sessionStore.loadSessionStore, "function");
assert.equal(typeof sessionStore.resolveSessionStoreEntry, "function");
assert.equal(typeof sessionStore.resolveAndPersistSessionFile, "function");
~~~

- [ ] 运行失败测试：

~~~bash
node --test tests/openclaw-sdk-compat.test.js
~~~

预期当前 `openclaw@2026.3.23-2` 报 `ERR_PACKAGE_PATH_NOT_EXPORTED`。

- [ ] 将 `peerDependencies.openclaw` 改为 `^2026.7.1-2`，新增 `devDependencies.openclaw=2026.7.1-2`，新增 `dependencies.chrono-node=2.10.1`：

~~~bash
npm install --save-exact chrono-node@2.10.1
npm install --save-dev --save-exact openclaw@2026.7.1-2
~~~

- [ ] 验证：

~~~bash
node --test tests/openclaw-sdk-compat.test.js
npm test
~~~

- [ ] 提交：

~~~bash
git add package.json package-lock.json tests/openclaw-sdk-compat.test.js
git commit -m "[配置] 升级OpenClaw SDK并引入时间解析"
~~~

---

## Task 2：TDD 实现严格的一次性提醒解析器

**文件：**

- 新增：`wecom/scheduler-fast-path.js`
- 新增：`tests/scheduler-fast-path.test.js`

- [ ] 先写测试，固定 `now = new Date("2026-08-02T00:00:00.000Z")`，覆盖：

- “今天9点10分提醒我开会”命中 `2026-08-02T01:10:00.000Z`。
- “明天上午10点向我问好”命中未来时间并提取“问好”。
- 显式年月日命中，时区为 `Asia/Shanghai`。
- 过去、超过 366 天、只有“9点”、多个时间、空内容均返回 `not_matched`。
- “每天、每周、每月、工作日、循环、重复”均回退。
- “执行脚本、运行命令、shell、bash、python”均回退。
- 群聊、图片、文件、配置关闭、用户不在 `allowUsers` 中均回退。
- `allowUsers:["*"]` 允许所有私聊用户；空数组不允许任何用户。

公开接口固定为：

~~~js
parseOneTimeReminder(text, { now })
isSchedulerFastPathEnabled(accountConfig, senderId)
tryHandleSchedulerFastPath(input, dependencies)
~~~

返回类型固定为：

~~~js
{ status: "not_matched", reason }
{ status: "handled", job, replyText }
{ status: "handled_error", error }
~~~

`handled_error` 不得回退模型，避免重复创建。

- [ ] 确认测试失败：

~~~bash
node --test tests/scheduler-fast-path.test.js
~~~

- [ ] 实现最小解析逻辑：

~~~js
const TIME_ZONE = "Asia/Shanghai";
const SHANGHAI_OFFSET_MINUTES = 480;
const MAX_FUTURE_MS = 366 * 24 * 60 * 60 * 1000;

const results = chrono.zh.hans.parse(
  text,
  { instant: now, timezone: SHANGHAI_OFFSET_MINUTES },
  { forwardDate: false },
);
~~~

约束：

- `results.length` 必须等于 1。
- 原文必须含“今天、明天、后天、YYYY年MM月DD日、MM月DD日”之一，不补猜缺失日期。
- `start.isCertain("hour")` 必须为真；未写分钟只允许明确“X点”，按整点处理。
- 提醒意图必须含“提醒、通知、叫我、向我、给我发、给我发送”之一。
- 先移除 chrono 时间片段，再只移除固定语法词；剩余内容为空则回退。
- 拒绝词优先于 chrono 结果。
- job ID 为 `wecom-reminder-YYYYMMDDHHmm-<8位随机串>`，不超过 64 字符。
- `createJob()` 只接受路由传入的归属：

~~~js
await createJob(
  {
    jobId,
    runAt: parsed.runAt,
    message: parsed.message,
    timezone: TIME_ZONE,
    notifyOn: ["failure"],
  },
  { agentId, accountId, config, now },
);
~~~

- [ ] 补错误测试：

- `createJob` 失败时发送一次“定时任务创建失败，请稍后重试”，不 append、不调用模型。
- 任务成功但确认发送失败时保留任务，不再创建、不调用模型。
- transcript 失败不影响任务与确认，只记错误。
- 性能节点依次为 `fast_path_matched`、`job_created`、`reply_sent`；日志不含 Token/Key。

- [ ] 验证并提交：

~~~bash
node --test tests/scheduler-fast-path.test.js
git add wecom/scheduler-fast-path.js tests/scheduler-fast-path.test.js
git commit -m "[新增] 增加企微一次性提醒快速解析"
~~~

---

## Task 3：增加快速路径配置

**文件：**

- 修改：`wecom/accounts.js`
- 修改：`openclaw.plugin.json`
- 修改：`tests/accounts-reserved-keys.test.js`
- 修改：`tests/manifest.test.js`

- [ ] 先写失败测试，配置结构固定为：

~~~json
{
  "channels": {
    "wecom": {
      "schedulerFastPath": {
        "enabled": true,
        "allowUsers": ["00252"]
      }
    }
  }
}
~~~

断言：

- `schedulerFastPath` 不会被识别成账号。
- dictionary 多账号模式下它作为共享配置进入每个 account。
- manifest 接受 `enabled:boolean`、`allowUsers:string[]`，拒绝额外字段和错误类型。

- [ ] 运行失败测试：

~~~bash
node --test tests/accounts-reserved-keys.test.js tests/manifest.test.js
~~~

- [ ] 在 `RESERVED_KEYS` 和 `SHARED_MULTI_ACCOUNT_KEYS` 同时加入 `schedulerFastPath`；在 manifest 的企微 channel properties 加入：

~~~json
{
  "schedulerFastPath": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "enabled": { "type": "boolean" },
      "allowUsers": {
        "type": "array",
        "items": { "type": "string" }
      }
    }
  }
}
~~~

代码默认关闭，不在配置中隐式开启。

- [ ] 验证并提交：

~~~bash
node --test tests/accounts-reserved-keys.test.js tests/manifest.test.js
npm test
git add wecom/accounts.js openclaw.plugin.json tests/accounts-reserved-keys.test.js tests/manifest.test.js
git commit -m "[配置] 增加企微定时提醒快速路径开关"
~~~

---

## Task 4：用 SDK 持久化快速路径会话

**文件：**

- 新增：`wecom/scheduler-fast-path-transcript.js`
- 新增：`tests/scheduler-fast-path-transcript.test.js`

- [ ] 先写失败测试。接口固定为：

~~~js
appendSchedulerFastPathTurn({
  core,
  config,
  route,
  ctxPayload,
  storePath,
  userText,
  assistantText,
  now,
})
~~~

覆盖已有 session、首次 session、user/assistant 顺序、parentId 链、唯一归属来源和 transcript update。禁止直接 `writeFile`/`appendFile` 写 JSONL。

- [ ] 确认测试失败：

~~~bash
node --test tests/scheduler-fast-path-transcript.test.js
~~~

- [ ] 从公开 SDK 导入：

~~~js
import {
  appendSessionTranscriptMessage,
  emitSessionTranscriptUpdate,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  loadSessionStore,
  resolveAndPersistSessionFile,
  resolveSessionStoreEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
~~~

顺序：

1. 调用 `core.session.recordSessionMetaFromInbound({storePath,sessionKey,ctx:ctxPayload})`。
2. `loadSessionStore(storePath,{skipCache:true})`。
3. `resolveSessionStoreEntry({store,sessionKey})`。
4. 无 session 时使用 `randomUUID()`。
5. `resolveAndPersistSessionFile()`，`agentId=route.agentId`，`sessionsDir=path.dirname(storePath)`。
6. `appendSessionTranscriptMessage()` 依次追加：

~~~js
{ role: "user", content: userText, timestamp: now }
~~~

~~~js
{
  role: "assistant",
  content: [{ type: "text", text: assistantText }],
  api: "openai-responses",
  provider: "openclaw",
  model: "wecom-scheduler-fast-path",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  },
  stopReason: "stop",
  timestamp: now
}
~~~

7. 每次 append 后带 `sessionFile`、`sessionKey`、`message`、`messageId` 调用 `emitSessionTranscriptUpdate()`。

- [ ] 验证并提交：

~~~bash
node --test tests/openclaw-sdk-compat.test.js tests/scheduler-fast-path-transcript.test.js
git add wecom/scheduler-fast-path-transcript.js tests/scheduler-fast-path-transcript.test.js
git commit -m "[新增] 持久化企微快速提醒会话"
~~~

---

## Task 5：接入企微 WS

**文件：**

- 修改：`wecom/ws-monitor.js`
- 修改：`tests/ws.e2e.test.js`

- [ ] 先写 E2E 失败测试，覆盖：

- 命中时不调用 Agent、不发思考占位，只发一条 `finish:true` 确认。
- 任务只在 `schedulerRoot/jobs/<route.agentId>/`。
- 任务为 message、未来 runAt、Asia/Shanghai、session-default。
- 重复 frame 只生成一个任务。
- 群聊、附件、循环继续走 Agent。
- 创建失败、确认失败、transcript 失败均不回退 Agent；成功任务不会被回滚。

- [ ] 确认失败：

~~~bash
node --test tests/ws.e2e.test.js
~~~

- [ ] 在媒体失败检查后、stream state 前构建并复用 inbound context：

~~~js
const { ctxPayload, storePath } = buildInboundContext({
  runtime,
  config,
  account,
  frame,
  body,
  text,
  mediaList,
  route,
  senderId,
  chatId,
  isGroupChat,
});
ctxPayload.CommandAuthorized = commandAuthorized;
~~~

普通路径仍在原位置调用 `setSessionChatInfo()` 和 `ensureDefaultSessionReasoningLevel()`。

- [ ] 在 `streamId` 和 `setMessageState()` 前插入：

~~~js
const fastPathResult = await tryHandleSchedulerFastPath(
  {
    accountConfig: account.config,
    config,
    senderId,
    accountId: account.accountId,
    agentId: route.agentId,
    messageId,
    text,
    now: new Date(perfStartedAt),
    isGroupChat,
    mediaCount: mediaList.length,
    sendReply: async (replyText) => {
      await sendWsReply({
        wsClient,
        frame,
        streamId: generateReqId("scheduler-fast-path"),
        text: replyText,
        finish: true,
        accountId: account.accountId,
      });
    },
    appendTranscript: async (replyText) => {
      await appendSchedulerFastPathTurn({
        core,
        config,
        route,
        ctxPayload,
        storePath,
        userText: text,
        assistantText: replyText,
        now: Date.now(),
      });
    },
    logPerf,
  },
);
if (fastPathResult.status !== "not_matched") return;
~~~

内部顺序必须为“创建任务 → 发送确认 → append transcript”，使 transcript 锁等待不影响可见确认。

- [ ] 验证并提交：

~~~bash
node --test tests/ws.e2e.test.js
node --test tests/scheduler-store.test.js tests/scheduler-runner.test.js tests/scheduler-service.test.js
npm test
git add wecom/ws-monitor.js tests/ws.e2e.test.js
git commit -m "[优化] 接入企微定时提醒快速路径"
~~~

---

## Task 6：完整回归和自审

- [ ] 运行：

~~~bash
npm test
cd /workspace/skills/repurchase-summary-auto
python3 tests/test_private_skill_regressions.py
cd /data/hyk-openclaw/openclaw-plugin-wecom
node --test tests/manifest.test.js tests/openclaw-sdk-compat.test.js
npx openclaw config validate
git diff 98a3fa5 --check
git status --short
~~~

- [ ] 自审：

- 未修改 Skill 发现、workspace、sandbox、密钥目录和 allow list。
- 无 Token、Key、secret、企微凭据进入日志、测试或提交。
- 新方法、变量、常量均有中文注释。
- 错误分支不会重复创建或回退模型。
- 默认关闭，字段统一为 `schedulerFastPath.enabled/allowUsers`。
- package、manifest、实现和测试字段、Date/ISO 类型一致。

- [ ] 如需小修，单独提交 `[修复] 完善企微快速提醒回归`。记录：

~~~bash
git log --oneline 98a3fa5..HEAD
git rev-parse HEAD
~~~

---

## Task 7：并行安装 OpenClaw 2026.7.1-2

- [ ] 安装独立 release，不修改 `/data/hyk-openclaw/openclaw`：

~~~bash
mkdir -p /data/hyk-openclaw/releases/openclaw-2026.7.1-2
npm install --prefix /data/hyk-openclaw/releases/openclaw-2026.7.1-2 --save-exact openclaw@2026.7.1-2
~~~

- [ ] 验证版本、SDK 和配置：

~~~bash
/data/hyk-openclaw/releases/openclaw-2026.7.1-2/node_modules/.bin/openclaw --version
node -e 'const b="/data/hyk-openclaw/releases/openclaw-2026.7.1-2/node_modules/openclaw";import(b+"/dist/plugin-sdk/agent-harness-runtime.js").then((m)=>{if(typeof m.appendSessionTranscriptMessage!=="function")process.exit(1)})'
node -e 'const b="/data/hyk-openclaw/releases/openclaw-2026.7.1-2/node_modules/openclaw";import(b+"/dist/plugin-sdk/session-store-runtime.js").then((m)=>{if(typeof m.resolveAndPersistSessionFile!=="function")process.exit(1)})'
/data/hyk-openclaw/releases/openclaw-2026.7.1-2/node_modules/.bin/openclaw config validate
/data/hyk-openclaw/releases/openclaw-2026.7.1-2/node_modules/.bin/openclaw plugins list
~~~

版本必须为 `2026.7.1-2`，插件必须加载；否则停止，不切服务。

---

## Task 8：备份、切换运行时和应用 00252 上下文金丝雀

- [ ] 创建备份并校验：

~~~bash
mkdir -p /data/hyk-openclaw/backups
backup_dir="$(mktemp -d /data/hyk-openclaw/backups/wecom-latency-20260802-XXXXXX)"
cp -a /root/.openclaw/openclaw.json "$backup_dir/openclaw.json"
cp -a /root/.openclaw/agents/wecom-dm-00252/sessions/sessions.json "$backup_dir/sessions.json"
cp -a /root/.openclaw/agents/wecom-dm-00252/sessions/41aa8656-81f4-4efb-a08a-ce84c30c1ce6.jsonl "$backup_dir/41aa8656-81f4-4efb-a08a-ce84c30c1ce6.jsonl"
cp -a /root/.config/systemd/user/openclaw-gateway.service "$backup_dir/openclaw-gateway.service"
sha256sum "$backup_dir"/*
~~~

记录实际 `backup_dir`。

- [ ] 确认下标：

~~~bash
openclaw config get 'agents.list[5].id'
~~~

必须严格为 `wecom-dm-00252`，否则停止并重新定位。

- [ ] dry-run 后应用：

~~~bash
openclaw config set --batch-json '[{"path":"agents.list[5].contextTokens","value":64000},{"path":"agents.defaults.compaction","value":{"mode":"safeguard","reserveTokensFloor":20000,"keepRecentTokens":16000,"maxHistoryShare":0.5,"recentTurnsPreserve":6,"identifierPolicy":"strict","truncateAfterCompaction":true,"notifyUser":false}},{"path":"agents.defaults.contextPruning","value":{"mode":"cache-ttl","ttl":"5m","keepLastAssistants":3}}]' --dry-run
openclaw config set --batch-json '[{"path":"agents.list[5].contextTokens","value":64000},{"path":"agents.defaults.compaction","value":{"mode":"safeguard","reserveTokensFloor":20000,"keepRecentTokens":16000,"maxHistoryShare":0.5,"recentTurnsPreserve":6,"identifierPolicy":"strict","truncateAfterCompaction":true,"notifyUser":false}},{"path":"agents.defaults.contextPruning","value":{"mode":"cache-ttl","ttl":"5m","keepLastAssistants":3}}]'
openclaw config validate
~~~

只有 `contextTokens` 是 per-agent；compaction/contextPruning 为 defaults。其他 Agent 仍使用原模型预算。

- [ ] 用 `apply_patch` 新增 `/root/.config/systemd/user/openclaw-gateway.service.d/20-runtime-release.conf`：

~~~ini
[Service]
ExecStart=
ExecStart=/root/.nvm/versions/node/v22.22.2/bin/node /data/hyk-openclaw/releases/openclaw-2026.7.1-2/node_modules/openclaw/dist/index.js gateway --port 18789
~~~

- [ ] 重启并检查：

~~~bash
env XDG_RUNTIME_DIR=/run/user/0 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/0/bus systemctl --user daemon-reload
env XDG_RUNTIME_DIR=/run/user/0 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/0/bus systemctl --user restart openclaw-gateway.service
openclaw gateway health
openclaw channels status
ps -eo pid,ppid,cmd | rg '[o]penclaw/releases/openclaw-2026.7.1-2/.+gateway'
~~~

- [ ] 显式压缩：

~~~bash
/data/hyk-openclaw/releases/openclaw-2026.7.1-2/node_modules/.bin/openclaw agent --agent wecom-dm-00252 --session-id 41aa8656-81f4-4efb-a08a-ce84c30c1ce6 --message '/compact 保留所有不透明标识符、用户偏好、已确认事项、当前任务状态和最近6轮对话。' --json --timeout 900
/data/hyk-openclaw/releases/openclaw-2026.7.1-2/node_modules/.bin/openclaw sessions --agent wecom-dm-00252 --json
~~~

session ID 不得被空白会话替换，`compactionCount>=1`，旧 transcript 保留 checkpoint。失败则恢复配置和备份 session，不创建新会话。

- [ ] 由 `00252` 询问最近 6 轮中的已知事项和不透明标识符，连续性正确后再开快速路径。

---

## Task 9：开启 00252 快速路径并实测

- [ ] 只为 `00252` 开启：

~~~bash
openclaw config set channels.wecom.schedulerFastPath '{"enabled":true,"allowUsers":["00252"]}' --strict-json --dry-run
openclaw config set channels.wecom.schedulerFastPath '{"enabled":true,"allowUsers":["00252"]}' --strict-json
openclaw config validate
env XDG_RUNTIME_DIR=/run/user/0 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/0/bus systemctl --user restart openclaw-gateway.service
openclaw gateway health
openclaw logs --plain --no-color --limit 200
~~~

日志必须有企微 authenticated、scheduler started，且无插件加载错误。

- [ ] `00252` 发送 5 条未来 2 至 10 分钟的明确私聊提醒。时间按执行时实际时间整体顺延：

~~~text
今天14点32分提醒我检查快速路径测试1
今天14点34分通知我检查快速路径测试2
今天14点36分叫我检查快速路径测试3
今天14点38分给我发送检查快速路径测试4
今天14点40分向我发送检查快速路径测试5
~~~

每条日志必须有三个性能节点，`reply_sent.elapsedMs<=3000`；5 条最近秩 P95 即最大值。任务必须在 `/data/openclaw/scheduler/jobs/wecom-dm-00252/`，到点真实送达且只执行一次。

- [ ] 发送 5 条回退输入：

~~~text
每天9点提醒我开会
明天9点或10点提醒我开会
9点提醒我开会
今天9点运行命令 echo ok
在合适的时候提醒我开会
~~~

必须有 `dispatch_start`，无 `fast_path_matched` 和新快速任务。

- [ ] 连续执行 20 条普通短对话，每条完成后再发下一条。记录 `first_visible_forwarded.elapsedMs`，排序后第 19 个为最近秩 P95，必须不高于 8000 ms，目标 5000 ms：

~~~bash
openclaw logs --json --limit 5000 --max-bytes 5000000
~~~

- [ ] 隔离回归：

~~~bash
openclaw sessions --agent wecom-dm-00252 --json
cd /workspace/skills/repurchase-summary-auto
python3 tests/test_private_skill_regressions.py
~~~

确认同一 transcript、64k 预算、私有 Skill 仅本人可见、共享 Skill 仍共享、Token/Key 未进入共享目录、任务 JSON 或日志。

---

## Task 10：扩大或保持金丝雀

- [ ] 只有快速提醒 P95、普通回复 P95、零误创建、会话连续性、隔离和全部回归同时通过才全量。

- [ ] 通过后迁移 contextTokens：

~~~bash
openclaw config set --batch-json '[{"path":"agents.defaults.contextTokens","value":64000}]' --dry-run
openclaw config set agents.defaults.contextTokens 64000 --strict-json
openclaw config unset 'agents.list[5].contextTokens'
openclaw config validate
~~~

- [ ] 快速路径全量必须另行确认；确认后：

~~~bash
openclaw config set channels.wecom.schedulerFastPath '{"enabled":true,"allowUsers":["*"]}' --strict-json
env XDG_RUNTIME_DIR=/run/user/0 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/0/bus systemctl --user restart openclaw-gateway.service
openclaw gateway health
openclaw channels status
~~~

任何门槛未满足则保持 `00252` 金丝雀。

---

## 回滚

- [ ] 关闭快速路径，不删除已创建任务：

~~~bash
openclaw config set channels.wecom.schedulerFastPath '{"enabled":false,"allowUsers":["00252"]}' --strict-json
~~~

- [ ] 金丝雀阶段移除本次上下文设置：

~~~bash
openclaw config unset 'agents.list[5].contextTokens'
openclaw config unset agents.defaults.compaction
openclaw config unset agents.defaults.contextPruning
~~~

全量后额外 `openclaw config unset agents.defaults.contextTokens`。

- [ ] 恢复旧 Gateway 入口，保留 override 副本：

~~~bash
mv /root/.config/systemd/user/openclaw-gateway.service.d/20-runtime-release.conf "$backup_dir/20-runtime-release.conf"
env XDG_RUNTIME_DIR=/run/user/0 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/0/bus systemctl --user daemon-reload
env XDG_RUNTIME_DIR=/run/user/0 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/0/bus systemctl --user restart openclaw-gateway.service
openclaw gateway health
~~~

- [ ] 默认不覆盖压缩后的活动 transcript，因为旧 checkpoint 和备份均保留。只有确认连续性损坏并停止 Gateway 后才恢复；恢复前再备份当前版本。
- [ ] 开关关闭后新代码惰性，无需紧急改 worktree。永久撤销使用 `git revert` 逐个撤销 `98a3fa5..HEAD` 的本计划实现提交，禁止 `git reset --hard`，不得擅自 push。

## 计划自审

- [x] 覆盖上下文预算、显式压缩、快速路径、会话持久化、权限隔离、错误处理、灰度、验证和回滚。
- [x] 版本、Agent/session、目录、配置字段、函数接口、代码片段、测试命令和提交均具体化。
- [x] 字段统一为 `schedulerFastPath.enabled/allowUsers`，Date/ISO/Asia-Shanghai 类型一致。
- [x] agentId 只取 `route.agentId`，accountId 只取解析 account。
- [x] 最新 OpenClaw side-by-side 安装，不触碰异常 dirty 源码目录。
- [x] 每个实现任务先失败测试，再最小实现，再回归和提交。
- [x] 未授权 push、未修改 allow list、未改变 Skill 或 Token/Key 隔离策略。
