# 配置API

<cite>
**本文引用的文件**
- [src/config/index.ts](file://src/config/index.ts)
- [config.example.jsonc](file://config.example.jsonc)
- [src/core/types.ts](file://src/core/types.ts)
- [src/index.ts](file://src/index.ts)
- [src/platforms/telegram.ts](file://src/platforms/telegram.ts)
- [src/platforms/feishu.ts](file://src/platforms/feishu.ts)
- [src/utils/logger.ts](file://src/utils/logger.ts)
- [src/core/engine.ts](file://src/core/engine.ts)
- [src/agents/claude.ts](file://src/agents/claude.ts)
- [package.json](file://package.json)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)
10. [附录](#附录)

## 简介
本文件系统性阐述本项目的配置API与配置加载机制，覆盖以下接口与能力：
- 配置接口定义：AppConfig、ProjectConfig、TelegramConfig、FeishuConfig、AgentConfig
- 配置文件加载顺序、优先级与合并规则
- 配置验证规则、默认值设置与错误处理机制
- 环境变量注入与JSONC解析
- 配置热更新、迁移与最佳实践

## 项目结构
配置相关的核心文件与职责如下：
- 配置加载与合并：src/config/index.ts
- 类型定义：src/core/types.ts
- 示例配置：config.example.jsonc
- 入口与日志：src/index.ts、src/utils/logger.ts
- 平台实现：src/platforms/telegram.ts、src/platforms/feishu.ts
- 引擎与Agent：src/core/engine.ts、src/agents/claude.ts
- 依赖声明：package.json

```mermaid
graph TB
A["入口: src/index.ts"] --> B["配置加载: src/config/index.ts"]
B --> C["类型定义: src/core/types.ts"]
B --> D["示例配置: config.example.jsonc"]
B --> E["日志: src/utils/logger.ts"]
A --> F["引擎: src/core/engine.ts"]
F --> G["Claude Agent: src/agents/claude.ts"]
A --> H["Telegram 平台: src/platforms/telegram.ts"]
A --> I["飞书平台: src/platforms/feishu.ts"]
A --> J["依赖: package.json"]
```

图表来源
- [src/index.ts:1-102](file://src/index.ts#L1-L102)
- [src/config/index.ts:1-242](file://src/config/index.ts#L1-L242)
- [src/core/types.ts:1-227](file://src/core/types.ts#L1-L227)
- [config.example.jsonc:1-93](file://config.example.jsonc#L1-L93)
- [src/utils/logger.ts:1-178](file://src/utils/logger.ts#L1-L178)
- [src/core/engine.ts:1-800](file://src/core/engine.ts#L1-L800)
- [src/agents/claude.ts:1-164](file://src/agents/claude.ts#L1-L164)
- [src/platforms/telegram.ts:1-610](file://src/platforms/telegram.ts#L1-L610)
- [src/platforms/feishu.ts:1-800](file://src/platforms/feishu.ts#L1-L800)
- [package.json:1-28](file://package.json#L1-L28)

章节来源
- [src/index.ts:1-102](file://src/index.ts#L1-L102)
- [src/config/index.ts:1-242](file://src/config/index.ts#L1-L242)
- [src/core/types.ts:1-227](file://src/core/types.ts#L1-L227)
- [config.example.jsonc:1-93](file://config.example.jsonc#L1-L93)
- [src/utils/logger.ts:1-178](file://src/utils/logger.ts#L1-L178)
- [src/core/engine.ts:1-800](file://src/core/engine.ts#L1-L800)
- [src/agents/claude.ts:1-164](file://src/agents/claude.ts#L1-L164)
- [src/platforms/telegram.ts:1-610](file://src/platforms/telegram.ts#L1-L610)
- [src/platforms/feishu.ts:1-800](file://src/platforms/feishu.ts#L1-L800)
- [package.json:1-28](file://package.json#L1-L28)

## 核心组件
- 配置接口定义
  - AppConfig：顶层应用配置，包含 agent、platforms、projects、logLevel
  - AgentConfig：Agent相关配置，含模型、权限模式、系统提示、设置来源等
  - TelegramConfig：Telegram平台配置，含token、allowedUsers、proxy
  - FeishuConfig：飞书平台配置，含appId、appSecret、allowedUsers
  - ProjectConfig：项目配置，含name、platform、workDir
- 配置加载与合并
  - 默认配置：defaultConfig
  - 加载顺序：Claude Code设置 → 项目配置文件（.jsonc/.json）→ 合并
  - 合并策略：项目配置 > Claude Code设置 > 默认配置
- 环境变量注入与解析
  - JSONC解析：支持注释与尾随逗号
  - 环境变量替换：${VAR}语法，递归替换对象
  - Claude Code环境变量映射：自动注入关键变量
- 日志级别与文件
  - 支持CC_LOG_LEVEL、CC_LOG_FILE环境变量
  - 日志文件轮转与大小限制

章节来源
- [src/core/types.ts:108-138](file://src/core/types.ts#L108-L138)
- [src/config/index.ts:20-30](file://src/config/index.ts#L20-L30)
- [src/config/index.ts:188-241](file://src/config/index.ts#L188-L241)
- [src/config/index.ts:138-186](file://src/config/index.ts#L138-L186)
- [src/config/index.ts:32-53](file://src/config/index.ts#L32-L53)
- [src/config/index.ts:77-105](file://src/config/index.ts#L77-L105)
- [src/config/index.ts:107-136](file://src/config/index.ts#L107-L136)
- [src/utils/logger.ts:10-177](file://src/utils/logger.ts#L10-L177)
- [src/index.ts:11-16](file://src/index.ts#L11-L16)

## 架构总览
配置加载与使用的关键流程如下：

```mermaid
sequenceDiagram
participant Entry as "入口 : src/index.ts"
participant Config as "配置加载 : src/config/index.ts"
participant Types as "类型定义 : src/core/types.ts"
participant Logger as "日志 : src/utils/logger.ts"
participant Engine as "引擎 : src/core/engine.ts"
participant Claude as "Agent : src/agents/claude.ts"
participant Tg as "Telegram : src/platforms/telegram.ts"
participant Fs as "飞书 : src/platforms/feishu.ts"
Entry->>Logger : initLogger(支持CC_LOG_LEVEL/CC_LOG_FILE)
Entry->>Config : loadConfig(configPath?)
Config->>Config : loadClaudeCodeSettings()
Config->>Config : parseJSONC/JSON + deepReplaceEnvVars
Config->>Logger : setLevel(logLevel)
Config-->>Entry : AppConfig
Entry->>Claude : new ClaudeAgent(AppConfig.agent)
Entry->>Tg : new TelegramPlatform(AppConfig.platforms.telegram)
Entry->>Fs : new FeishuPlatform(AppConfig.platforms.feishu)
Entry->>Engine : new Engine({appConfig, agents, platforms})
Engine->>Engine : 初始化会话/目录/技能注册
Entry->>Tg : start(handler)
Entry->>Fs : start(handler)
```

图表来源
- [src/index.ts:11-96](file://src/index.ts#L11-L96)
- [src/config/index.ts:188-241](file://src/config/index.ts#L188-L241)
- [src/utils/logger.ts:167-177](file://src/utils/logger.ts#L167-L177)
- [src/core/engine.ts:35-66](file://src/core/engine.ts#L35-L66)
- [src/agents/claude.ts:18-32](file://src/agents/claude.ts#L18-L32)
- [src/platforms/telegram.ts:291-312](file://src/platforms/telegram.ts#L291-L312)
- [src/platforms/feishu.ts:1-800](file://src/platforms/feishu.ts#L1-L800)

## 详细组件分析

### 配置接口定义
- AppConfig
  - agent: AgentConfig
  - platforms: 包含 telegram?: TelegramConfig、feishu?: FeishuConfig
  - projects: ProjectConfig[]
  - logLevel?: 'debug' | 'info' | 'warn' | 'error'
- AgentConfig
  - model?: string
  - permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan'
  - systemPrompt?: string | { type: 'preset'; preset: 'claude_code'; append?: string }
  - maxTokens?: number
  - settingSources?: ('user' | 'project' | 'local')[]
- TelegramConfig
  - enabled?: boolean
  - allowedUsers?: string[]
  - token: string
  - proxy?: string
- FeishuConfig
  - enabled?: boolean
  - allowedUsers?: string[]
  - appId: string
  - appSecret: string
- ProjectConfig
  - name: string
  - platform: string
  - workDir: string

章节来源
- [src/core/types.ts:108-138](file://src/core/types.ts#L108-L138)
- [src/core/types.ts:19-26](file://src/core/types.ts#L19-L26)
- [src/core/types.ts:108-119](file://src/core/types.ts#L108-L119)
- [src/core/types.ts:121-126](file://src/core/types.ts#L121-L126)
- [src/core/types.ts:128-138](file://src/core/types.ts#L128-L138)

### 配置加载与合并规则
- 默认配置：defaultConfig
  - agent: 默认模型、权限模式、系统提示、设置来源
  - platforms: {}
  - projects: []
- 加载顺序与候选路径
  - 1) Claude Code设置：~/.claude/settings.json（存在时才加载）
  - 2) 项目配置文件候选：config.jsonc → config.json → configPath
  - 3) 合并策略：项目配置 > Claude Code设置 > 默认配置
- 环境变量注入
  - JSONC/JSON内容中支持${VAR}语法，递归替换
  - Claude Code env映射：自动注入ANTHROPIC_*与代理相关变量
- 日志级别
  - 优先使用项目配置中的logLevel；否则使用默认'info'

```mermaid
flowchart TD
Start(["开始"]) --> LoadClaude["加载 ~/.claude/settings.json"]
LoadClaude --> HasClaude{"存在？"}
HasClaude -- 否 --> TryFiles["尝试候选配置文件"]
HasClaude -- 是 --> ApplyEnv["应用 Claude Code 环境变量映射"]
ApplyEnv --> TryFiles
TryFiles --> Found{"找到配置文件？"}
Found -- 否 --> UseDefault["使用默认配置"]
Found -- 是 --> Parse["解析 JSONC/JSON 并替换环境变量"]
Parse --> Merge["合并: 项目 > Claude > 默认"]
Merge --> SetLogLevel["设置日志级别"]
SetLogLevel --> Done(["完成"])
UseDefault --> Done
```

图表来源
- [src/config/index.ts:188-241](file://src/config/index.ts#L188-L241)
- [src/config/index.ts:55-75](file://src/config/index.ts#L55-L75)
- [src/config/index.ts:77-105](file://src/config/index.ts#L77-L105)
- [src/config/index.ts:138-186](file://src/config/index.ts#L138-L186)
- [src/config/index.ts:226-229](file://src/config/index.ts#L226-L229)

章节来源
- [src/config/index.ts:20-30](file://src/config/index.ts#L20-L30)
- [src/config/index.ts:188-241](file://src/config/index.ts#L188-L241)
- [src/config/index.ts:32-53](file://src/config/index.ts#L32-L53)
- [src/config/index.ts:77-105](file://src/config/index.ts#L77-L105)
- [src/config/index.ts:107-136](file://src/config/index.ts#L107-L136)
- [src/config/index.ts:226-229](file://src/config/index.ts#L226-L229)

### 验证规则与默认值
- 验证规则
  - 平台配置：enabled字段为false时不启动对应平台
  - Telegram：需提供token
  - 飞书：需提供appId/appSecret
  - 用户白名单：allowedUsers为空表示不限制
  - 日志级别：仅接受'info'/'debug'/'warn'/'error'
- 默认值
  - Agent：model默认为claude-sonnet-4-6；permissionMode默认acceptEdits；systemPrompt默认preset为claude_code；settingSources默认['user','project']
  - 平台：enabled默认true；allowedUsers默认[]
  - 日志：logLevel默认'info'

章节来源
- [src/config/index.ts:20-30](file://src/config/index.ts#L20-L30)
- [src/index.ts:36-48](file://src/index.ts#L36-L48)
- [src/core/types.ts:108-119](file://src/core/types.ts#L108-L119)
- [src/core/types.ts:115-119](file://src/core/types.ts#L115-L119)
- [src/core/types.ts:121-126](file://src/core/types.ts#L121-L126)
- [src/utils/logger.ts:18-23](file://src/utils/logger.ts#L18-L23)

### 错误处理机制
- 配置文件不存在
  - 项目配置文件未找到时记录警告并使用默认配置
  - Claude Code设置不存在时记录调试日志并跳过
- JSON解析失败
  - JSONC解析失败时抛出错误并记录
  - 项目配置JSON解析失败时记录错误并继续尝试其他候选
- 环境变量替换
  - 未匹配到的环境变量替换为空字符串
- Claude Code环境变量
  - 仅在process.env未设置时才注入映射变量
- 日志
  - initLogger支持CC_LOG_LEVEL/CC_LOG_FILE
  - 日志文件轮转与大小限制

章节来源
- [src/config/index.ts:217-221](file://src/config/index.ts#L217-L221)
- [src/config/index.ts:66-74](file://src/config/index.ts#L66-L74)
- [src/config/index.ts:138-186](file://src/config/index.ts#L138-L186)
- [src/config/index.ts:32-53](file://src/config/index.ts#L32-L53)
- [src/config/index.ts:77-105](file://src/config/index.ts#L77-L105)
- [src/utils/logger.ts:167-177](file://src/utils/logger.ts#L167-L177)

### 环境变量注入与JSONC解析
- JSONC解析
  - 支持单行注释//与多行注释/* ... */
  - 支持尾随逗号
  - 逐字符扫描，保持字符串内注释不被移除
- 环境变量替换
  - ${VAR}语法，递归遍历对象树
  - 未匹配变量替换为空字符串
- Claude Code环境变量映射
  - 将ANTHROPIC_AUTH_TOKEN映射为ANTHROPIC_API_KEY
  - 将ANTHROPIC_BASE_URL映射为ANTHROPIC_BASE_URL
  - 将ANTHROPIC_MODEL映射为CLAUDE_MODEL
  - 代理相关变量映射HTTPS_PROXY/HTTP_PROXY

章节来源
- [src/config/index.ts:138-186](file://src/config/index.ts#L138-L186)
- [src/config/index.ts:32-53](file://src/config/index.ts#L32-L53)
- [src/config/index.ts:77-105](file://src/config/index.ts#L77-L105)

### 配置热更新与迁移
- 热更新
  - 当前实现为一次性加载：入口启动时加载配置，随后未提供动态重载逻辑
  - 若需热更新，建议在入口处监听配置文件变化并重新调用loadConfig，然后重建Agent/平台/引擎实例
- 配置迁移
  - 未提供自动迁移脚本
  - 建议在升级时比对config.example.jsonc与现有配置，手动迁移新增字段

章节来源
- [src/index.ts:19-20](file://src/index.ts#L19-L20)
- [src/config/index.ts:188-241](file://src/config/index.ts#L188-L241)
- [config.example.jsonc:1-93](file://config.example.jsonc#L1-L93)

### 配置示例与最佳实践
- 示例配置
  - 参考config.example.jsonc，包含agent、platforms、projects、logLevel等字段
  - Telegram/飞书均支持enabled、allowedUsers、token/appId/appSecret等
- 最佳实践
  - 使用~/.claude/settings.json统一管理Claude Code环境变量，减少重复配置
  - 通过${VAR}语法注入令牌与代理，避免硬编码
  - 为不同平台分别配置projects，明确workDir
  - 使用CC_LOG_LEVEL/CC_LOG_FILE控制日志级别与输出位置
  - 为Telegram/飞书配置allowedUsers以限制访问

章节来源
- [config.example.jsonc:1-93](file://config.example.jsonc#L1-L93)
- [src/index.ts:11-16](file://src/index.ts#L11-L16)
- [src/config/index.ts:188-241](file://src/config/index.ts#L188-L241)

## 依赖关系分析
- 配置加载依赖
  - 读取~/.claude/settings.json（可选）
  - 读取config.jsonc/config.json（可选）
  - 递归替换环境变量
  - 合并配置并设置日志级别
- 平台与Agent依赖
  - Telegram/飞书平台依赖AppConfig.platforms
  - Claude Agent依赖AppConfig.agent与工作目录
  - 引擎依赖AppConfig.projects与Agent/平台实例

```mermaid
graph LR
Types["类型定义: types.ts"] --> Config["配置加载: config/index.ts"]
Config --> Logger["日志: utils/logger.ts"]
Config --> Index["入口: index.ts"]
Index --> Engine["引擎: core/engine.ts"]
Engine --> Claude["Agent: agents/claude.ts"]
Index --> Tg["Telegram: platforms/telegram.ts"]
Index --> Fs["飞书: platforms/feishu.ts"]
Package["依赖: package.json"] --> Tg
Package --> Fs
Package --> Claude
```

图表来源
- [src/core/types.ts:1-227](file://src/core/types.ts#L1-L227)
- [src/config/index.ts:1-242](file://src/config/index.ts#L1-L242)
- [src/utils/logger.ts:1-178](file://src/utils/logger.ts#L1-L178)
- [src/index.ts:1-102](file://src/index.ts#L1-L102)
- [src/core/engine.ts:1-800](file://src/core/engine.ts#L1-L800)
- [src/agents/claude.ts:1-164](file://src/agents/claude.ts#L1-L164)
- [src/platforms/telegram.ts:1-610](file://src/platforms/telegram.ts#L1-L610)
- [src/platforms/feishu.ts:1-800](file://src/platforms/feishu.ts#L1-L800)
- [package.json:1-28](file://package.json#L1-L28)

章节来源
- [src/core/types.ts:1-227](file://src/core/types.ts#L1-L227)
- [src/config/index.ts:1-242](file://src/config/index.ts#L1-L242)
- [src/utils/logger.ts:1-178](file://src/utils/logger.ts#L1-L178)
- [src/index.ts:1-102](file://src/index.ts#L1-L102)
- [src/core/engine.ts:1-800](file://src/core/engine.ts#L1-L800)
- [src/agents/claude.ts:1-164](file://src/agents/claude.ts#L1-L164)
- [src/platforms/telegram.ts:1-610](file://src/platforms/telegram.ts#L1-L610)
- [src/platforms/feishu.ts:1-800](file://src/platforms/feishu.ts#L1-L800)
- [package.json:1-28](file://package.json#L1-L28)

## 性能考量
- 配置加载
  - JSONC解析采用逐字符扫描，复杂度O(n)，对大配置文件影响有限
  - 环境变量替换递归遍历对象，注意避免深层嵌套导致的性能开销
- 日志
  - 日志级别过滤在输出前完成，避免不必要的格式化
  - 文件轮转在写入前检查大小，避免频繁IO
- 平台与Agent
  - Telegram/飞书平台的消息处理为异步，支持并发处理
  - Claude Agent使用流式事件，避免一次性缓冲大量文本

[本节为通用性能讨论，无需特定文件来源]

## 故障排查指南
- 配置文件未生效
  - 检查候选路径：config.jsonc → config.json → configPath
  - 确认JSONC语法正确，注释与尾随逗号是否符合规范
  - 确认环境变量名拼写正确，${VAR}是否存在于process.env
- Claude Code设置未生效
  - 确认~/.claude/settings.json存在且可读
  - 检查权限模式与模型映射是否正确
- 平台未启动
  - 检查enabled字段与必需字段（Telegram: token；飞书: appId/appSecret）
  - 检查allowedUsers白名单是否包含当前用户
- 日志问题
  - 检查CC_LOG_LEVEL/CC_LOG_FILE环境变量
  - 确认日志文件路径可写，磁盘空间充足

章节来源
- [src/config/index.ts:188-241](file://src/config/index.ts#L188-L241)
- [src/config/index.ts:138-186](file://src/config/index.ts#L138-L186)
- [src/config/index.ts:77-105](file://src/config/index.ts#L77-L105)
- [src/index.ts:36-48](file://src/index.ts#L36-L48)
- [src/utils/logger.ts:167-177](file://src/utils/logger.ts#L167-L177)

## 结论
本项目的配置API以清晰的接口定义、严格的加载顺序与合并规则、完善的环境变量注入与日志控制，提供了稳定可靠的配置体系。建议在生产环境中结合示例配置与最佳实践，配合Claude Code设置与环境变量，实现安全、可控、可观测的部署与运维。

[本节为总结性内容，无需特定文件来源]

## 附录
- 示例配置字段说明
  - agent：模型、权限模式、系统提示、设置来源
  - platforms.telegram：enabled、token、allowedUsers、proxy
  - platforms.feishu：enabled、appId、appSecret、allowedUsers
  - projects：name、platform、workDir
  - logLevel：debug/info/warn/error
- 依赖库
  - @anthropic-ai/claude-agent-sdk、grammy、@larksuiteoapi/node-sdk、https-proxy-agent、undici

章节来源
- [config.example.jsonc:1-93](file://config.example.jsonc#L1-L93)
- [package.json:15-26](file://package.json#L15-L26)