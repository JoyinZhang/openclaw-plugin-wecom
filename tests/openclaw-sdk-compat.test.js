import assert from "node:assert/strict";
import test from "node:test";

test("OpenClaw SDK exposes transcript persistence helpers", async () => {
    // 会话运行时模块用于追加消息并通知 transcript 更新。
    const agentHarness = await import("openclaw/plugin-sdk/agent-harness-runtime");
    // 会话存储模块用于定位并持久化指定 Agent 的会话文件。
    const sessionStore = await import("openclaw/plugin-sdk/session-store-runtime");

    assert.equal(typeof agentHarness.appendSessionTranscriptMessage, "function");
    assert.equal(typeof agentHarness.emitSessionTranscriptUpdate, "function");
    assert.equal(typeof sessionStore.loadSessionStore, "function");
    assert.equal(typeof sessionStore.resolveSessionStoreEntry, "function");
    assert.equal(typeof sessionStore.resolveAndPersistSessionFile, "function");
});
