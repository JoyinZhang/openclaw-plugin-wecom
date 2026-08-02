import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));

describe("openclaw plugin manifest", () => {
  it("declares channel config metadata for cold-path OpenClaw validation", () => {
    assert.equal(manifest.kind, "channel");
    assert.deepEqual(manifest.channels, ["wecom"]);
    assert.equal(manifest.channelConfigs?.wecom?.schema?.type, "object");
    assert.equal(manifest.channelConfigs.wecom.schema.additionalProperties, true);
  });

  it("declares the strict scheduler fast-path channel schema", () => {
    // 快速路径子配置必须拒绝拼写错误或未知权限字段。
    const schema = manifest.channelConfigs?.wecom?.schema?.properties?.schedulerFastPath;
    assert.equal(schema?.type, "object");
    assert.equal(schema?.additionalProperties, false);
    assert.deepEqual(schema?.properties?.enabled, { type: "boolean" });
    assert.deepEqual(schema?.properties?.allowUsers, {
      type: "array",
      items: { type: "string" },
    });
    assert.deepEqual(Object.keys(schema?.properties ?? {}).sort(), ["allowUsers", "enabled"]);
  });

  it("declares agent tool contracts for registered tools", () => {
    assert.deepEqual(new Set(manifest.contracts?.tools), new Set(["wecom_mcp", "stage_browser_media", "image_studio", "schedule_job"]));
  });
});
