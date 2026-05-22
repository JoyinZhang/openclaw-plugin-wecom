# Agent Skills 自动化挂载功能

## 背景

沙箱化 agent 无法安装独享 skill，因为：
1. `/workspace/skills/` 是只读挂载的共享目录
2. 容器内无法写入持久化数据
3. 每次新建 agent 都需要手动配置挂载并重启网关

## 功能实现

### 核心改动

**workspace-template.js**
- 新增 `ensureAgentSkillsSandboxBind()` 函数
- 自动创建 `/data/openclaw/workspaces/<agent-id>/skills/` 目录
- 自动配置 `workspace` 路径指向新目录
- 自动添加 skills rw bind 挂载
- 在 `ensureDynamicAgentListed()` 中调用，与 exports 挂载同步执行

**权限要求**
- skills 目录必须是 `root:root 755`（容器以 root 运行但 CapDrop ALL）
- `ensureSandboxWritableDirectory()` 已调整为 root:root 权限

### 自动化流程

新 agent 创建时（用户首次发消息触发）：
```
1. ensureDynamicAgentListed() 被调用
2. upsertAgentIdOnlyEntry() 添加 agent 条目
3. ensureAgentExportsSandboxBind() 添加 exports 挂载
4. ensureAgentSkillsSandboxBind() 添加 skills 挂载 ← 新增
5. writeConfigFile() 写入配置
6. 网关热重载，无需重启
```

### 使用方式

Agent 在沙箱内使用 `skill-installer` 共享 skill：
```bash
# 安装独享 skill
mkdir -p /data/openclaw/workspaces/<agent-id>/skills/my-skill/
# 写入 SKILL.md（带 YAML frontmatter）
# 250ms 内自动生效
```

## 测试覆盖

- `tests/workspace-template.test.js` 新增 skills bind 测试用例
- 验证目录创建、权限设置、挂载配置、重复调用幂等性

## 相关文件

- `wecom/workspace-template.js` - 核心逻辑
- `tests/workspace-template.test.js` - 测试
- `/data/openclaw/skills/skill-installer/SKILL.md` - 共享指导 skill

## 与 exports 挂载的关系

| 特性 | exports 挂载 | skills 挂载 |
|------|-------------|-------------|
| 目录 | `/data/openclaw/exports/<id>/` | `/data/openclaw/workspaces/<id>/skills/` |
| 用途 | 持久化文件导出 | 持久化独享 skill |
| 权限 | root:root 755 | root:root 755 |
| 自动化 | ✅ 已有 | ✅ 本次新增 |

## 向后兼容

- 已有 agent 不会自动迁移（需手动添加配置）
- 新建 agent 自动获得 skills 挂载能力
- 不影响现有 exports 挂载逻辑
