/**
 * 为当前路由 Agent 构造请求级 OpenClaw 运行配置。
 * 依赖 agents.list 中的 contextTokens 与 models.providers 中的模型配置。
 * 使用时只把返回值传给本次 dispatcher；原始共享配置不会被修改。
 *
 * @param {object} config OpenClaw 共享配置。
 * @param {string} agentId 当前请求已解析出的 Agent ID。
 * @returns {object} 当前请求使用的配置；无需覆盖时返回原配置。
 */
export function buildAgentContextRuntimeConfig(config, agentId) {
  // Agent 列表用于定位当前路由对应的独立运行上限。
  const agentList = Array.isArray(config?.agents?.list) ? config.agents.list : [];
  // 路由 Agent ID 按 OpenClaw 规则规范化后用于配置匹配。
  const normalizedAgentId = normalizeAgentIdForMatch(agentId);
  // Agent 配置只按已解析的规范 ID 读取，禁止从用户文本选择配置。
  const agentConfig = agentList.find(
    (entry) => normalizeAgentIdForMatch(entry?.id) === normalizedAgentId,
  );
  // Agent 上下文上限必须是正数，其他值保持 OpenClaw 原有行为。
  const agentContextTokens = normalizePositiveTokenLimit(agentConfig?.contextTokens);
  if (agentContextTokens === null) {
    return config;
  }

  // Provider 映射是 OpenClaw 解析运行时模型上限的配置入口。
  const providers = config?.models?.providers;
  if (!providers || typeof providers !== "object") {
    return config;
  }

  // 请求级 Provider 映射仅在首个配置节点需要覆盖时复制。
  let runtimeProviders = providers;
  // 变更标记用于在无需覆盖时保留原配置对象引用。
  let configChanged = false;

  for (const [providerId, providerConfig] of Object.entries(providers)) {
    // 非对象配置不属于有效 Provider 节点，交由 OpenClaw 原校验流程处理。
    if (!providerConfig || typeof providerConfig !== "object") {
      continue;
    }

    // Provider 运行上限用于保留已有更严格的请求预算。
    const providerContextTokens = normalizePositiveTokenLimit(providerConfig.contextTokens);
    // Provider 原生窗口用于防止请求上限超过模型服务实际容量。
    const providerContextWindow = normalizePositiveTokenLimit(providerConfig.contextWindow);
    // Provider 的所有正数限制共同参与最小值计算。
    const providerTokenLimits = [
      agentContextTokens,
      providerContextTokens,
      providerContextWindow,
    ].filter((limit) => limit !== null);
    // Provider 请求上限不得高于 Agent 上限、已有上限或原生窗口。
    const effectiveProviderContextTokens = Math.min(...providerTokenLimits);
    // 模型列表只更新已配置项，不根据别名或会话状态推导、追加模型。
    const providerModels = Array.isArray(providerConfig.models) ? providerConfig.models : [];
    // 请求级模型列表仅在首个模型需要修改时复制。
    let runtimeModels = providerModels;

    for (const [modelIndex, modelConfig] of providerModels.entries()) {
      // 非对象模型声明保持原样，由 OpenClaw 原校验流程处理。
      if (!modelConfig || typeof modelConfig !== "object") {
        continue;
      }

      // 模型原有上限用于防止请求级覆盖抬高更严格的模型预算。
      const modelContextTokens = normalizePositiveTokenLimit(modelConfig.contextTokens);
      // 模型原生窗口用于防止 contextTokens 覆盖服务的真实容量。
      const modelContextWindow = normalizePositiveTokenLimit(modelConfig.contextWindow);
      // 模型的 Provider 上限、已有上限和原生窗口共同参与最小值计算。
      const modelTokenLimits = [
        effectiveProviderContextTokens,
        modelContextTokens,
        modelContextWindow,
      ].filter((limit) => limit !== null);
      // 模型有效上限取全部正数限制中的最小值。
      const effectiveModelContextTokens = Math.min(...modelTokenLimits);
      if (modelConfig.contextTokens === effectiveModelContextTokens) {
        continue;
      }

      if (runtimeModels === providerModels) {
        runtimeModels = [...providerModels];
      }
      // 请求级模型只覆盖 contextTokens，其余能力声明和元数据保持不变。
      runtimeModels[modelIndex] = {
        ...modelConfig,
        contextTokens: effectiveModelContextTokens,
      };
    }

    // Provider 自身和模型列表都已满足限制时保留原节点引用。
    const providerChanged =
      providerConfig.contextTokens !== effectiveProviderContextTokens ||
      runtimeModels !== providerModels;
    if (!providerChanged) {
      continue;
    }

    if (runtimeProviders === providers) {
      runtimeProviders = { ...providers };
    }
    // 请求级 Provider 只覆盖预算与必要的模型列表，不修改共享配置。
    runtimeProviders[providerId] = {
      ...providerConfig,
      contextTokens: effectiveProviderContextTokens,
      ...(runtimeModels !== providerModels ? { models: runtimeModels } : {}),
    };
    configChanged = true;
  }

  if (!configChanged) {
    return config;
  }

  return {
    ...config,
    models: {
      ...config.models,
      providers: runtimeProviders,
    },
  };
}

/**
 * 规范化 token 上限，只接受有限正数并向下取整。
 * 依赖 JavaScript Number；用于过滤缺失值和无效配置。
 *
 * @param {unknown} value 待校验的 token 上限。
 * @returns {number|null} 有效正整数，或 null。
 */
function normalizePositiveTokenLimit(value) {
  // 数值上限用于拒绝字符串和无穷值。
  const numericValue = typeof value === "number" && Number.isFinite(value) ? value : null;
  if (numericValue === null) {
    return null;
  }
  // 整数上限先向下取整，避免返回零或负数。
  const normalizedValue = Math.floor(numericValue);
  return normalizedValue > 0 ? normalizedValue : null;
}

/**
 * 按 OpenClaw 路由规则规范化 Agent ID，用于匹配配置项。
 * 依赖 OpenClaw 2026.7.1 的 ID 字符集与 64 字符长度限制。
 *
 * @param {unknown} value 待规范化的 Agent ID。
 * @returns {string} 可用于路由比较的规范 Agent ID。
 */
function normalizeAgentIdForMatch(value) {
  // 字符串值先移除两端空白，非字符串按空 ID 处理。
  const trimmedValue = typeof value === "string" ? value.trim() : "";
  if (!trimmedValue) {
    return "main";
  }

  // 大小写规范值与 OpenClaw 路由保持一致。
  const normalizedValue = trimmedValue.toLowerCase();
  if (/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(trimmedValue)) {
    return normalizedValue;
  }

  // 非法字符替换为连字符，并清理边界和长度。
  const sanitizedValue = normalizedValue
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .slice(0, 64);
  return sanitizedValue || "main";
}
