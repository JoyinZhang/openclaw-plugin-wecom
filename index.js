import { logger } from "./logger.js";
import {
  wecomChannelPlugin,
  handleSubagentDeliveryTarget,
  handleSubagentSpawned,
  handleSubagentEnded,
} from "./wecom/channel-plugin.js";
import { createWeComMcpTool } from "./wecom/mcp-tool.js";
import { createImageStudioTool } from "./wecom/image-studio-tool.js";
import { createStageBrowserMediaTool } from "./wecom/browser-media-tool.js";
import { createScheduleJobTool } from "./wecom/scheduler-tool.js";
import { resolveQwenImageToolsConfig, wecomPluginConfigSchema } from "./wecom/plugin-config.js";
import { getSessionChatInfo, setOpenclawConfig, setRuntime } from "./wecom/state.js";
import { buildReplyMediaGuidance } from "./wecom/ws-monitor.js";
import { listAccountIds, resolveAccount } from "./wecom/accounts.js";
import { createCallbackHandler } from "./wecom/callback-inbound.js";
import { prepareWecomMessageToolParams } from "./wecom/outbound-sender-protocol.js";
import { reconcileAgentExportsSandboxBinds } from "./wecom/workspace-template.js";


function reconcileAgentSandboxConfigOnRegister(api) {
  const result = reconcileAgentExportsSandboxBinds(api.config);
  if (!result.changed) {
    return;
  }

  logger.info("WeCom: reconciled agent sandbox config", {
    agentIds: result.updatedAgentIds,
    defaultsChanged: result.defaultsChanged === true,
  });

  const configRuntime = api.runtime?.config;
  if (!configRuntime?.writeConfigFile) {
    logger.warn("WeCom: agent sandbox config updated in memory but config write runtime is unavailable", {
      agentIds: result.updatedAgentIds,
      defaultsChanged: result.defaultsChanged === true,
    });
    return;
  }

  const hasChannels = api.config?.channels && typeof api.config.channels === "object";
  if (!hasChannels) {
    logger.warn("WeCom: skipping config write for agent sandbox config because config is missing channels", {
      agentIds: result.updatedAgentIds,
      defaultsChanged: result.defaultsChanged === true,
      keys: Object.keys(api.config || {}),
    });
    return;
  }

  try {
    const writeResult = configRuntime.writeConfigFile(api.config);
    Promise.resolve(writeResult)
      .then(() => {
        logger.info("WeCom: persisted agent sandbox config", {
          agentIds: result.updatedAgentIds,
          defaultsChanged: result.defaultsChanged === true,
        });
      })
      .catch((err) => {
        logger.warn("WeCom: failed to persist agent sandbox config", {
          agentIds: result.updatedAgentIds,
          defaultsChanged: result.defaultsChanged === true,
          error: err?.message || String(err),
        });
      });
  } catch (err) {
    logger.warn("WeCom: failed to persist agent sandbox config", {
      agentIds: result.updatedAgentIds,
      defaultsChanged: result.defaultsChanged === true,
      error: err?.message || String(err),
    });
  }
}

const plugin = {
  id: "wecom",
  name: "Enterprise WeChat",
  description: "Enterprise WeChat AI Bot channel plugin for OpenClaw",
  configSchema: wecomPluginConfigSchema,
  register(api) {
    logger.info("Registering WeCom WS plugin");
    setRuntime(api.runtime);
    setOpenclawConfig(api.config);
    reconcileAgentSandboxConfigOnRegister(api);
    // Expose the WeCom MCP bridge through the channel-agent tool path as well.
    // The generic plugin-tool resolver may run on a different surface from channel plugins;
    // channel tools are included directly in PI agent tool construction.
    wecomChannelPlugin.agentTools = () => [createWeComMcpTool()];
    api.registerTool((ctx = {}) => {
      const messageChannel = ctx.messageChannel ?? ctx.channelId;
      const requesterUserId =
        messageChannel === "wecom" ? String(ctx.requesterSenderId ?? "").trim() || undefined : undefined;
      const sessionChat = getSessionChatInfo(ctx.sessionKey);
      return createWeComMcpTool({
        requesterUserId,
        accountId: ctx.agentAccountId,
        chatId: sessionChat?.chatId,
        chatType: sessionChat?.chatType,
      });
    }, { name: "wecom_mcp" });
    api.registerTool(createStageBrowserMediaTool(), { name: "stage_browser_media" });
    api.registerTool(createScheduleJobTool(), { name: "schedule_job" });

    const qwenImageToolsConfig = resolveQwenImageToolsConfig(api.pluginConfig);
    if (qwenImageToolsConfig.enabled) {
      api.registerTool(createImageStudioTool(qwenImageToolsConfig), { name: "image_studio" });
      logger.info(
        `[image_studio] Registered with provider "${qwenImageToolsConfig.provider}" using qwen(generate=${qwenImageToolsConfig.models.qwen.generate}, edit=${qwenImageToolsConfig.models.qwen.edit}) wan(generate=${qwenImageToolsConfig.models.wan.generate}, edit=${qwenImageToolsConfig.models.wan.edit})`,
      );
    }

    api.registerChannel({ plugin: wecomChannelPlugin });

    // Register HTTP callback endpoints for all accounts that have callback config
    for (const accountId of listAccountIds(api.config)) {
      const account = resolveAccount(api.config, accountId);
      if (!account?.callbackConfig) continue;
      const { path: cbPath } = account.callbackConfig;
      logger.info(`[CB] Registering callback endpoint for account=${accountId} path=${cbPath}`);
      api.registerHttpRoute({
        path: cbPath,
        auth: "plugin",
        match: "prefix",
        handler: createCallbackHandler({ account, config: api.config, runtime: api.runtime }),
      });
    }

    api.on("before_prompt_build", (_event, ctx) => {
      if (ctx.channelId !== "wecom") {
        return;
      }
      const guidance = buildReplyMediaGuidance(api.config, ctx.agentId);
      return { appendSystemContext: guidance };
    });

    api.on("subagent_delivery_target", handleSubagentDeliveryTarget);
    api.on("subagent_spawned", handleSubagentSpawned);
    api.on("subagent_ended", handleSubagentEnded);

    api.on("before_tool_call", (event, ctx) => {
      if (event.toolName !== "message") {
        return;
      }
      const params = prepareWecomMessageToolParams(event.params, ctx.agentId);
      if (params === event.params) {
        return;
      }
      return { params };
    });
  },
};

export default plugin;
export const register = (api) => plugin.register(api);
