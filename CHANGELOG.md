# WeCom Plugin 更新日志

## v3.3.0 (2026-05-22)

### ✨ 新功能

#### Agent 独享 Skill 自动化挂载
- 新增 `ensureAgentSkillsSandboxBind()` 函数，自动为新 agent 配置 skills 目录挂载
- 新建 agent 时自动创建 `/data/openclaw/workspaces/<agent-id>/skills/` 目录
- 自动设置 `workspace` 路径和 rw bind 挂载
- 与 exports 挂载同步执行，无需手动配置或重启网关
- 权限设置为 `root:root 755`，兼容容器 CapDrop ALL 限制

#### Agent API 降级发送机制
- 新增 `sendFinalReplyViaAgentApiFallback()` 函数
- 当 WebSocket 最终回复发送失败时，自动降级使用 Agent API 发送
- 提升消息投递可靠性，减少消息丢失

### 🔧 改进

#### 插件注册时自动协调配置
- `index.js` 新增 `reconcileAgentExportsOnRegister()` 函数
- 插件注册时自动检查并补全缺失的 exports 和 skills binds
- 避免因配置遗漏导致 agent 无法正常工作

#### 热重载状态持久化
- `ws-state.js` 使用 `globalThis` 保存 `pendingReplies` 队列
- 插件热重载时不会丢失待发送的回复消息
- 提升系统稳定性

#### 回复媒体路径增强
- `ws-monitor.js` 增强 `resolveReplyMediaLocalRoots()` 支持 exports 目录
- 新增 `/workspace/exports/` 路径解析和遍历检查
- 更新回复媒体指导文档，明确 exports 目录使用规范
- 生成的可下载文件必须写入 `/workspace/exports/` 而非 `/workspace/`

### 🐛 修复

#### 模板字符串兼容性
- `ws-monitor.js` 修复模板字符串在特定环境下的解析问题
- 将 `` `等待模型响应 ${seconds}s` `` 改为字符串拼接

#### 配置写入安全性
- `index.js` 增强配置写入前的检查逻辑
- 缺少 `channels` 配置时跳过写入，避免配置损坏

### 📝 文档

- 新增 `CHANGELOG-agent-skills.md` 详细说明 agent skills 功能
- 更新回复媒体使用示例和最佳实践

### 🧪 测试

- `workspace-template.test.js` 新增 skills bind 测试用例
  - 验证目录创建、权限设置、挂载配置
  - 验证重复调用幂等性
  - 验证 workspace 路径自动设置
- `reply-media-directive.test.js` 新增 exports 路径测试
- `ws.e2e.test.js` 新增 Agent API 降级发送测试
- `ws-monitor.finish-thinking.test.js` 修复测试断言
- `manifest.test.js` 更新测试用例

---

## v3.2.0 (之前版本)

- 企微问题修复和稳定性改进
- MCP 文档技能支持
