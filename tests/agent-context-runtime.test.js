import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildAgentContextRuntimeConfig } from "../wecom/agent-context-runtime.js";

describe("buildAgentContextRuntimeConfig", () => {
  it("caps the inherited primary when an agent only overrides fallbacks", () => {
    // 共享配置模拟默认主模型与 Agent 独立 fallback 覆盖。
    const config = {
      agents: {
        defaults: {
          model: {
            primary: "qwen/qwen3.7-plus",
            fallbacks: ["default/default-model"],
          },
        },
        list: [
          {
            id: "wecom-dm-00252",
            contextTokens: 64_000,
            model: { fallbacks: ["backup/backup-model"] },
          },
        ],
      },
      models: {
        providers: {
          qwen: {
            models: [{ id: "qwen3.7-plus", contextWindow: 1_000_000 }],
          },
          backup: {
            models: [{ id: "backup-model", contextWindow: 200_000 }],
          },
        },
      },
    };

    // 请求配置必须覆盖 OpenClaw 实际可能选择的默认主模型和 Agent fallback。
    const runtimeConfig = buildAgentContextRuntimeConfig(config, "wecom-dm-00252");

    assert.equal(runtimeConfig.models.providers.qwen.contextTokens, 64_000);
    assert.equal(runtimeConfig.models.providers.qwen.models[0].contextTokens, 64_000);
    assert.equal(runtimeConfig.models.providers.backup.contextTokens, 64_000);
    assert.equal(runtimeConfig.models.providers.backup.models[0].contextTokens, 64_000);
  });

  it("caps the canonical model row for an auth-profile-qualified model", () => {
    // Agent 主模型带 auth profile 后缀，Provider 中只声明规范模型 ID。
    const config = {
      agents: {
        list: [
          {
            id: "wecom-dm-00252",
            contextTokens: 64_000,
            model: { primary: "qwen/qwen3.7-plus@work" },
          },
        ],
      },
      models: {
        providers: {
          qwen: {
            models: [{ id: "qwen3.7-plus", contextWindow: 1_000_000 }],
          },
        },
      },
    };

    // 请求配置必须限制原模型行，不能新增带 auth profile 后缀的假模型。
    const runtimeConfig = buildAgentContextRuntimeConfig(config, "wecom-dm-00252");

    assert.equal(runtimeConfig.models.providers.qwen.contextTokens, 64_000);
    assert.equal(runtimeConfig.models.providers.qwen.models.length, 1);
    assert.equal(runtimeConfig.models.providers.qwen.models[0].id, "qwen3.7-plus");
    assert.equal(runtimeConfig.models.providers.qwen.models[0].contextTokens, 64_000);
  });

  it("caps normalized provider rows when the selected model uses an alias", () => {
    // 默认模型 alias 指向大小写不同的已配置 Provider 键。
    const config = {
      agents: {
        defaults: {
          model: { primary: "fast" },
          models: {
            "qwen/qwen3.7-plus": { alias: "fast" },
          },
        },
        list: [{ id: "wecom-dm-00252", contextTokens: 64_000 }],
      },
      models: {
        providers: {
          QWEN: {
            models: [{ id: "qwen3.7-plus", contextWindow: 1_000_000 }],
          },
        },
      },
    };

    // 请求配置按实际 Provider 节点设置上限，不依赖 alias 文本解析。
    const runtimeConfig = buildAgentContextRuntimeConfig(config, "wecom-dm-00252");

    assert.equal(runtimeConfig.models.providers.QWEN.contextTokens, 64_000);
    assert.equal(runtimeConfig.models.providers.QWEN.models[0].contextTokens, 64_000);
  });
  it("never raises native provider or model context windows", () => {
    // 共享配置分别提供更小的 Provider 原生窗口和模型原生窗口。
    const config = {
      agents: {
        list: [{ id: "wecom-dm-00252", contextTokens: 64_000 }],
      },
      models: {
        providers: {
          qwen: {
            contextWindow: 48_000,
            models: [
              { id: "small-model", contextWindow: 32_000 },
              { id: "provider-window-model" },
            ],
          },
        },
      },
    };

    // 请求预算不得因写入 contextTokens 而超过任一原生上下文窗口。
    const runtimeConfig = buildAgentContextRuntimeConfig(config, "wecom-dm-00252");

    assert.equal(runtimeConfig.models.providers.qwen.contextTokens, 48_000);
    assert.equal(runtimeConfig.models.providers.qwen.models[0].contextTokens, 32_000);
    assert.equal(runtimeConfig.models.providers.qwen.models[1].contextTokens, 48_000);
  });

  it("matches routed agent ids using OpenClaw normalization", () => {
    // 配置中的合法大写 Agent ID 会被 OpenClaw 路由规范化为小写。
    const config = {
      agents: {
        list: [{ id: "WeCom-DM-00252", contextTokens: 64_000 }],
      },
      models: {
        providers: {
          qwen: {
            models: [{ id: "qwen3.7-plus", contextWindow: 1_000_000 }],
          },
        },
      },
    };

    // 已规范化的路由 ID 仍必须命中原配置中的 Agent 上限。
    const runtimeConfig = buildAgentContextRuntimeConfig(config, "wecom-dm-00252");

    assert.equal(runtimeConfig.models.providers.qwen.contextTokens, 64_000);
    assert.equal(runtimeConfig.models.providers.qwen.models[0].contextTokens, 64_000);
  });

  it("returns the shared config when every configured cap is already stricter", () => {
    // Provider 与模型已有上限均小于 Agent 上限，无需创建请求级副本。
    const config = {
      agents: {
        list: [{ id: "wecom-dm-00252", contextTokens: 64_000 }],
      },
      models: {
        providers: {
          qwen: {
            contextTokens: 16_000,
            models: [{ id: "qwen3.7-plus", contextTokens: 8_000 }],
          },
        },
      },
    };

    // 无配置变化时保留共享对象引用，避免无意义复制。
    const runtimeConfig = buildAgentContextRuntimeConfig(config, "wecom-dm-00252");

    assert.strictEqual(runtimeConfig, config);
  });

  it("ignores fractional agent limits that normalize to zero", () => {
    // 小于一个 token 的数值不是有效正整数上限。
    const config = {
      agents: {
        list: [{ id: "wecom-dm-00252", contextTokens: 0.5 }],
      },
      models: {
        providers: {
          qwen: {
            models: [{ id: "qwen3.7-plus", contextWindow: 1_000_000 }],
          },
        },
      },
    };

    // 无效上限必须保持 OpenClaw 原有配置与对象引用。
    const runtimeConfig = buildAgentContextRuntimeConfig(config, "wecom-dm-00252");

    assert.strictEqual(runtimeConfig, config);
  });

});
