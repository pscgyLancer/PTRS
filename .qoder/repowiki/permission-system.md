# 权限系统文档

## 概述

ptrs 的权限系统与 Claude Code 的 `settings.json` 配置完全兼容，支持灵活的权限控制和受保护目录的特殊处理。

## 配置结构

### 与 Claude Code 兼容的配置

```jsonc
{
  "agent": {
    "permissions": {
      "allow": ["Edit", "Write", "Bash"],
      "deny": [],
      "ask": [],
      "defaultMode": "bypassPermissions"
    },
    "skipDangerousModePermissionPrompt": true
  }
}
```

### 配置项说明

| 配置项 | 类型 | 说明 |
|--------|------|------|
| `permissions.allow` | `string[]` | 允许的操作规则，如 `Edit`, `Write`, `Bash` |
| `permissions.deny` | `string[]` | 拒绝的操作规则 |
| `permissions.ask` | `string[]` | 需要询问的操作规则 |
| `permissions.defaultMode` | `PermissionMode` | 默认权限模式 |
| `skipDangerousModePermissionPrompt` | `boolean` | 跳过危险模式权限提示 |

### 权限模式

- `default`: 默认模式，每次操作都需要确认
- `acceptEdits`: 自动接受文件编辑操作
- `bypassPermissions`: 跳过所有权限检查（危险）
- `plan`: 规划模式，只生成计划不执行

## bypassPermissions 模式行为

### 普通目录

在 `bypassPermissions` 模式下，普通目录（如 `src/`、`docs/`）的操作自动允许，不会弹出权限申请。

### 受保护目录

**重要发现**：Claude Code SDK 对 `.claude/skills/` 目录有硬编码的写入保护。

即使设置了 `bypassPermissions` 模式和 `allowDangerouslySkipPermissions: true`，也无法自动绕过此限制。

#### 受保护目录的行为

| 目录类型 | 行为 |
|----------|------|
| 普通目录 | 自动允许 |
| `.claude/skills/` | 弹出权限卡片，需用户授权 |

#### 权限卡片示例

```
⚠️ 权限请求

🔒 受保护目录访问

Agent 想要使用 Edit

`D:\Project\.claude\skills\my-skill\SKILL.md`

[允许] [拒绝] [允许所有]
```

#### "允许所有"的限制

- 对普通目录：生效，自动允许
- 对受保护目录：不生效，仍需单独授权

## SDK 硬编码保护机制

### 保护表现

当尝试写入 `.claude/skills/` 目录时：

1. SDK 返回 `permission_denials` 错误
2. 错误信息：`"Claude requested permissions to write to ... but you haven't granted it yet"`
3. 工具调用被阻止，不会执行

### 技术细节

这是 Claude Code CLI 层的安全机制，不是 ptrs 或 SDK 可以配置的。即使：

- 设置 `permissionMode: 'bypassPermissions'`
- 设置 `allowDangerouslySkipPermissions: true`
- 配置 `permissions.allow: ['Edit(*)', 'Write(*)']`

也无法绕过对 `.claude/skills/` 的保护。

### 解决方案

ptrs 采用以下方案处理：

1. **Engine 层检测**：在 `createPermissionHandler` 中检测受保护目录
2. **权限回调**：对受保护目录启用权限回调机制
3. **IM 卡片**：通过 Telegram/飞书发送权限申请卡片
4. **用户授权**：用户点击按钮授权后，操作继续执行

## 权限规则格式

### 通配符规则

SDK 要求权限规则使用通配符格式：

| 简写格式 | 完整格式 |
|----------|----------|
| `Edit` | `Edit(*)` |
| `Write` | `Write(*)` |
| `Bash` | `Bash(*)` |

ptrs 会自动转换简写格式为完整格式。

### 配置示例

```jsonc
{
  "agent": {
    "permissions": {
      // 简写格式（自动转换为 Edit(*), Write(*), Bash(*)）
      "allow": ["Edit", "Write", "Bash"],
      "deny": [],
      "ask": [],
      "defaultMode": "bypassPermissions"
    },
    "skipDangerousModePermissionPrompt": true
  }
}
```

## 相关文件

- `src/core/types.ts` - 权限类型定义
- `src/config/index.ts` - 配置加载与解析
- `src/agents/claude.ts` - Agent 权限集成
- `src/core/engine.ts` - 权限处理逻辑
- `config.example.jsonc` - 配置示例

## 最佳实践

1. **开发环境**：使用 `bypassPermissions` 模式，提高效率
2. **受保护目录**：首次访问 `.claude/skills/` 时授权，后续同会话内无需重复授权
3. **生产环境**：建议使用 `acceptEdits` 或 `default` 模式，更安全
4. **权限规则**：使用简写格式即可，ptrs 会自动转换

## 故障排查

### 权限申请没有弹出

检查：
- `permissions.defaultMode` 是否设置为 `bypassPermissions`
- `canUseTool` 回调是否正确注册
- Engine 层是否正确注入权限处理器

### 受保护目录无法写入

这是预期行为。需要：
- 等待权限卡片弹出
- 点击"允许"按钮
- 或切换到普通目录操作

### ZodError 权限格式错误

确保 `PermissionResult` 返回格式正确：
- `allow`: `{ behavior: 'allow' }`
- `deny`: `{ behavior: 'deny', message: '原因' }`
