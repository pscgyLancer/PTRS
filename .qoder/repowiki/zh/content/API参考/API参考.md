# API参考

<cite>
**本文档引用的文件**
- [src/index.ts](file://src/index.ts)
- [src/core/types.ts](file://src/core/types.ts)
- [src/config/index.ts](file://src/config/index.ts)
- [src/platforms/feishu.ts](file://src/platforms/feishu.ts)
- [src/platforms/telegram.ts](file://src/platforms/telegram.ts)
- [src/agents/claude.ts](file://src/agents/claude.ts)
- [src/core/engine.ts](file://src/core/engine.ts)
- [src/utils/logger.ts](file://src/utils/logger.ts)
- [src/core/command.ts](file://src/core/command.ts)
- [src/core/session.ts](file://src/core/session.ts)
- [src/core/skill.ts](file://src/core/skill.ts)
- [config.example.jsonc](file://config.example.jsonc)
- [package.json](file://package.json)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考虑](#性能考虑)
8. [故障排除指南](#故障排除指南)
9. [结论](#结论)
10. [附录](#附录)

## 简介
本API参考文档面向开发者与运维人员，系统性梳理了AI IM Bridge的公共接口、类型定义、配置选项与使用示例。文档覆盖：
- 平台适配器接口（Platform）、Agent接口（Agent）与配置接口（AppConfig、PlatformConfigBase等）
- 类型定义（枚举、接口、常量）与数据模型
- 错误码对照表、异常处理指南与版本兼容性信息
- 每个API的参数说明、返回值定义与最佳实践

## 项目结构
项目采用模块化设计，核心模块包括：
- 核心类型与引擎：定义统一的Agent/Platform接口、消息与配置类型，以及消息处理引擎
- 平台实现：Telegram与飞书平台适配器
- Agent实现：Claude Agent封装
- 配置加载：支持从Claude Code设置与项目配置合并
- 工具：日志、会话管理、技能注册表、命令解析

```mermaid
graph TB
subgraph "应用入口"
IDX["src/index.ts<br/>应用启动与平台绑定"]
end
subgraph "核心"
TYPES["src/core/types.ts<br/>类型与接口定义"]
ENGINE["src/core/engine.ts<br/>消息处理引擎"]
CMD["src/core/command.ts<br/>命令解析"]
SESSION["src/core/session.ts<br/>会话管理"]
SKILL["src/core/skill.ts<br/>技能注册表"]
end
subgraph "平台实现"
TEL["src/platforms/telegram.ts<br/>Telegram 平台"]
FS["src/platforms/feishu.ts<br/>飞书 平台"]
end
subgraph "Agent实现"
CLAUDE["src/agents/claude.ts<br/>Claude Agent"]
end
subgraph "配置与工具"
CFG["src/config/index.ts<br/>配置加载"]
LOG["src/utils/logger.ts<br/>日志工具"]
end
IDX --> ENGINE
ENGINE --> TEL
ENGINE --> FS
ENGINE --> CLAUDE
ENGINE --> SESSION
ENGINE --> SKILL
ENGINE --> CMD
CFG --> IDX
LOG --> IDX
LOG --> ENGINE
LOG --> TEL
LOG --> FS
LOG --> CLAUDE
```

图表来源
- [src/index.ts:1-102](file://src/index.ts#L1-L102)
- [src/core/engine.ts:1-943](file://src/core/engine.ts#L1-L943)
- [src/core/types.ts:1-227](file://src/core/types.ts#L1-L227)
- [src/platforms/telegram.ts:1-610](file://src/platforms/telegram.ts#L1-L610)
- [src/platforms/feishu.ts:1-1668](file://src/platforms/feishu.ts#L1-L1668)
- [src/agents/claude.ts:1-164](file://src/agents/claude.ts#L1-L164)
- [src/config/index.ts:1-242](file://src/config/index.ts#L1-L242)
- [src/utils/logger.ts:1-178](file://src/utils/logger.ts#L1-L178)

章节来源
- [src/index.ts:1-102](file://src/index.ts#L1-L102)
- [src/core/types.ts:1-227](file://src/core/types.ts#L1-L227)

## 核心组件
本节概述关键接口与类型，便于快速查阅。

- Agent接口
  - 方法：chat(prompt, sessionId, onEvent) → Promise<{ sessionId, result }>
  - 可选方法：clearSession(sessionId)、listSessions(ctx?)、setCwd(cwd)
  - 事件类型：text、tool_use、tool_result、error、done

- Platform接口
  - 方法：start(handler)、send(chatId, text, options?)、editMessage(chatId, messageId, text, options?)
  - 可选方法：sendStreaming(chatId, options?) → Promise<StreamingController>、react(chatId, messageId, emoji)、unreact(chatId, messageId, reactionId?)、indicateTyping(chatId)、stop()、setCardDataProvider(provider)
  - 选项：SendOptions（parseMode、replyTo、inlineKeyboard）

- 配置接口
  - AppConfig：agent、platforms（telegram、feishu）、projects、logLevel
  - AgentConfig：model、permissionMode、systemPrompt、maxTokens、settingSources
  - PlatformConfigBase：enabled、allowedUsers
  - TelegramConfig：token、proxy
  - FeishuConfig：appId、appSecret

- 数据模型
  - PlatformMessage、AgentEvent、Session、AgentSessionInfo、DirCardData、StatusCardData、SessionListCardData、SkillsCardData、ParsedCommand、CommandType

章节来源
- [src/core/types.ts:28-80](file://src/core/types.ts#L28-L80)
- [src/core/types.ts:102-138](file://src/core/types.ts#L102-L138)
- [src/core/types.ts:140-227](file://src/core/types.ts#L140-L227)

## 架构总览
应用启动后，加载配置，初始化Agent与平台，建立消息路由与卡片数据提供者，然后启动各平台监听消息。引擎负责解析命令、路由到Agent或平台原生卡片、处理流式输出与错误。

```mermaid
sequenceDiagram
participant Boot as "应用启动(src/index.ts)"
participant Cfg as "配置加载(src/config/index.ts)"
participant Agent as "Claude Agent(src/agents/claude.ts)"
participant Plat as "平台(telegram/feishu)"
participant Eng as "引擎(src/core/engine.ts)"
Boot->>Cfg : loadConfig()
Cfg-->>Boot : AppConfig
Boot->>Agent : new ClaudeAgent(config)
Boot->>Plat : new Telegram/Feishu(config)
Boot->>Eng : new Engine({agents, platforms, appConfig})
Eng->>Plat : setCardDataProvider(...)
Plat->>Eng : start(handler)
Plat->>Eng : handleMessage(msg)
Eng->>Agent : chat(prompt, sessionId, onEvent)
Agent-->>Eng : 事件(text/tool_use/error/done)
Eng-->>Plat : send/editMessage 或 sendStreaming
```

图表来源
- [src/index.ts:22-82](file://src/index.ts#L22-L82)
- [src/config/index.ts:188-241](file://src/config/index.ts#L188-L241)
- [src/agents/claude.ts:34-109](file://src/agents/claude.ts#L34-L109)
- [src/core/engine.ts:173-288](file://src/core/engine.ts#L173-L288)

## 详细组件分析

### Agent接口与Claude Agent实现
- Agent接口职责
  - 统一的对话能力：chat(prompt, sessionId, onEvent)
  - 会话生命周期：clearSession、listSessions（可选）
  - 环境配置：setCwd（可选）
- Claude Agent实现要点
  - 使用Claude Agent SDK进行对话，支持流式事件
  - 事件类型：text（增量文本）、tool_use（工具使用）、error、done
  - 会话管理：维护agentSessionId映射，支持listSessions
  - 环境配置：model、permissionMode、systemPrompt、settingSources、cwd

```mermaid
classDiagram
class Agent {
+string name
+chat(prompt, sessionId, onEvent) Promise~{sessionId,result}~
+clearSession(sessionId)*
+listSessions(ctx?)*
+setCwd(cwd)*
}
class ClaudeAgent {
+constructor(config)
+chat(prompt, sessionId, onEvent) Promise~{sessionId,result}~
+clearSession(sessionId)
+listSessions() Promise~AgentSessionInfo[]~
+setCwd(cwd)
+setModel(model)
+setPermissionMode(mode)
}
Agent <|.. ClaudeAgent
```

图表来源
- [src/core/types.ts:28-39](file://src/core/types.ts#L28-L39)
- [src/agents/claude.ts:12-164](file://src/agents/claude.ts#L12-L164)

章节来源
- [src/core/types.ts:28-39](file://src/core/types.ts#L28-L39)
- [src/agents/claude.ts:12-164](file://src/agents/claude.ts#L12-L164)

### Platform接口与平台实现
- Platform接口职责
  - 生命周期：start(handler)
  - 消息发送：send、editMessage（可选）
  - 交互能力：react/unreact、indicateTyping（可选）
  - 流式输出：sendStreaming（可选）→ StreamingController
  - 原生卡片：sendHelpCard/sendHelpMenu/sendCommandCard（可选）
  - 停止：stop（可选）
  - 卡片数据提供者：setCardDataProvider
- Telegram平台实现
  - 使用grammy框架，支持代理、长轮询、InlineKeyboard
  - 流式控制器：TelegramStreamingController，支持多消息与打字机效果
  - 话题隔离：chatId编码为chatId:threadId
  - 错误处理：BotError捕获与降级策略
- 飞书平台实现
  - 使用@larksuiteoapi/node-sdk，支持卡片渲染与交互
  - 帮助卡片、状态卡片、会话列表卡片、技能卡片构建
  - 会话切换、目录选择、权限模式与模型选择的卡片交互

```mermaid
classDiagram
class Platform {
+string name
+start(handler) Promise~void~
+send(chatId, text, options?) Promise~void~
+editMessage(chatId, messageId, text, options?)* Promise~void~
+sendStreaming(chatId, options?)* Promise~StreamingController~
+sendHelpCard(chatId, groupKey?)* Promise~void~
+sendHelpMenu(chatId, groupKey?)* Promise~void~
+sendCommandCard(chatId, command, args?)* Promise~boolean~
+react(chatId, messageId, emoji) Promise~string|void~
+unreact(chatId, messageId, reactionId?)* Promise~void~
+indicateTyping(chatId)* Promise~void~
+stop()* Promise~void~
+setCardDataProvider(provider)* void
}
class TelegramPlatform {
+constructor(config)
+start(handler) Promise~void~
+send(chatId, text, options?) Promise~void~
+editMessage(chatId, messageId, text, options?) Promise~void~
+sendStreaming(chatId, options?) Promise~StreamingController~
+sendHelpMenu(chatId, groupKey?) Promise~void~
+react(chatId, messageId, emoji) Promise~string~
+unreact(chatId, messageId) Promise~void~
+indicateTyping(chatId) Promise~void~
+stop() Promise~void~
}
class FeishuPlatform {
+constructor(config)
+start(handler) Promise~void~
+send(chatId, text, options?) Promise~void~
+sendHelpCard(chatId, groupKey?) Promise~void~
+sendCommandCard(chatId, command, args?) Promise~boolean~
+react(chatId, messageId, emoji) Promise~string~
+unreact(chatId, messageId) Promise~void~
+indicateTyping(chatId) Promise~void~
+stop() Promise~void~
}
Platform <|.. TelegramPlatform
Platform <|.. FeishuPlatform
```

图表来源
- [src/core/types.ts:61-80](file://src/core/types.ts#L61-L80)
- [src/platforms/telegram.ts:275-610](file://src/platforms/telegram.ts#L275-L610)
- [src/platforms/feishu.ts:1-1668](file://src/platforms/feishu.ts#L1-L1668)

章节来源
- [src/core/types.ts:61-80](file://src/core/types.ts#L61-L80)
- [src/platforms/telegram.ts:275-610](file://src/platforms/telegram.ts#L275-L610)
- [src/platforms/feishu.ts:1-1668](file://src/platforms/feishu.ts#L1-L1668)

### 配置接口与加载机制
- 配置来源与优先级
  - Claude Code设置（~/.claude/settings.json）→ 项目配置（config.json/.jsonc）→ 默认配置
  - 支持环境变量替换与JSONC注释解析
- 关键配置项
  - agent：model、permissionMode、systemPrompt、settingSources
  - platforms：telegram（token、proxy、allowedUsers）、feishu（appId、appSecret、allowedUsers）
  - projects：name、platform、workDir
  - logLevel：debug/info/warn/error
- 配置加载流程
  - 读取Claude Code设置并应用环境变量映射
  - 解析项目配置（支持.jsonc），替换环境变量
  - 合并配置并设置日志级别

```mermaid
flowchart TD
Start(["开始"]) --> LoadClaude["加载 Claude Code 设置"]
LoadClaude --> ApplyEnv["应用环境变量映射"]
ApplyEnv --> LoadProject["加载项目配置(.json/.jsonc)"]
LoadProject --> ParseJSONC["解析 JSONC 注释"]
ParseJSONC --> ReplaceEnv["替换环境变量"]
ReplaceEnv --> MergeConfig["合并配置项目 > Claude > 默认"]
MergeConfig --> SetLogLevel["设置日志级别"]
SetLogLevel --> Done(["返回 AppConfig"])
```

图表来源
- [src/config/index.ts:55-241](file://src/config/index.ts#L55-L241)

章节来源
- [src/config/index.ts:188-241](file://src/config/index.ts#L188-L241)
- [config.example.jsonc:1-93](file://config.example.jsonc#L1-L93)

### 消息处理引擎与命令系统
- 引擎职责
  - 会话管理：SessionManager（持久化）
  - 技能注册：SkillRegistry（扫描SKILL.md）
  - 命令解析：parseCommand、getHelpText
  - 消息路由：平台消息→命令/技能→Agent→平台输出
- 命令类型与行为
  - 会话管理：new、sessions、switch、clear、stop
  - 配置设置：mode、model、dir
  - 信息查看：status、skills、help
- 流式输出与错误处理
  - 支持平台sendStreaming，流式控制器更新文本
  - 统一错误事件与日志记录

```mermaid
sequenceDiagram
participant Plat as "平台"
participant Eng as "引擎"
participant Agent as "Agent"
participant Sess as "会话管理"
participant Skill as "技能注册表"
Plat->>Eng : handleMessage(msg)
Eng->>Eng : parseCommand(msg.content)
alt 是命令
Eng->>Eng : executeCommand(type, args)
Eng->>Sess : sessions.clear/switch/getOrCreate
Eng->>Skill : skills.resolve(name)
Eng->>Agent : chat(prompt, sessionId, onEvent)
Agent-->>Eng : 事件(text/tool_use/error/done)
Eng-->>Plat : send/editMessage 或 sendStreaming
else 是技能
Eng->>Skill : skills.resolve(name)
Eng->>Agent : chat(prompt, sessionId, onEvent)
Agent-->>Eng : 事件(text/tool_use/error/done)
Eng-->>Plat : send(editMessage)
else 普通对话
Eng->>Sess : getOrCreate
Eng->>Agent : chat(prompt, sessionId, onEvent)
Agent-->>Eng : 事件(text/tool_use/error/done)
Eng-->>Plat : send(editMessage) 或 sendStreaming
end
```

图表来源
- [src/core/engine.ts:173-739](file://src/core/engine.ts#L173-L739)
- [src/core/command.ts:23-72](file://src/core/command.ts#L23-L72)
- [src/core/session.ts:20-152](file://src/core/session.ts#L20-L152)
- [src/core/skill.ts:16-181](file://src/core/skill.ts#L16-L181)

章节来源
- [src/core/engine.ts:173-739](file://src/core/engine.ts#L173-L739)
- [src/core/command.ts:23-72](file://src/core/command.ts#L23-L72)
- [src/core/session.ts:20-152](file://src/core/session.ts#L20-L152)
- [src/core/skill.ts:16-181](file://src/core/skill.ts#L16-L181)

### 日志工具
- 功能特性
  - 级别过滤：debug/info/warn/error
  - 文件输出：支持轮转（最大大小）
  - 终端彩色输出
  - 环境变量配置：CC_LOG_FILE、CC_LOG_LEVEL
- 使用方式
  - initLogger(config) 初始化
  - logger.setLevel(level)、logger.setFile(file)
  - logger.debug/info/warn/error()

章节来源
- [src/utils/logger.ts:1-178](file://src/utils/logger.ts#L1-L178)

## 依赖关系分析
- 外部依赖
  - @anthropic-ai/claude-agent-sdk：Claude Agent能力
  - @larksuiteoapi/node-sdk：飞书SDK
  - grammy：Telegram SDK
  - https-proxy-agent：代理支持
  - undici：HTTP客户端
- 内部模块耦合
  - 引擎依赖Agent、Platform、Session、Skill、Command
  - 平台实现依赖类型定义与日志
  - Agent实现依赖SDK与日志
  - 配置加载依赖类型定义与日志

```mermaid
graph LR
Pkg["package.json"] --> SDK["@anthropic-ai/claude-agent-sdk"]
Pkg --> Lark["@larksuiteoapi/node-sdk"]
Pkg --> Gram["grammy"]
Pkg --> Proxy["https-proxy-agent"]
Pkg --> Und["undici"]
IDX["src/index.ts"] --> Types["src/core/types.ts"]
IDX --> Eng["src/core/engine.ts"]
Eng --> TEL["src/platforms/telegram.ts"]
Eng --> FS["src/platforms/feishu.ts"]
Eng --> CLAUDE["src/agents/claude.ts"]
Eng --> SES["src/core/session.ts"]
Eng --> CMD["src/core/command.ts"]
Eng --> SKILL["src/core/skill.ts"]
CFG["src/config/index.ts"] --> IDX
LOG["src/utils/logger.ts"] --> IDX
LOG --> Eng
LOG --> TEL
LOG --> FS
LOG --> CLAUDE
```

图表来源
- [package.json:15-26](file://package.json#L15-L26)
- [src/index.ts:3-9](file://src/index.ts#L3-L9)
- [src/core/engine.ts:6-11](file://src/core/engine.ts#L6-L11)

章节来源
- [package.json:1-28](file://package.json#L1-L28)
- [src/index.ts:3-9](file://src/index.ts#L3-L9)

## 性能考虑
- 流式输出优化
  - TelegramStreamingController采用定时刷新与多消息拼接，避免频繁编辑导致的API限制
  - 飞书平台使用卡片渲染，减少消息体积与网络开销
- 会话与技能缓存
  - SkillRegistry缓存技能列表，降低重复扫描成本
  - SessionManager异步持久化，防抖写入
- 并发与资源
  - 平台消息处理并发（不同话题互不影响）
  - 代理配置仅对Telegram生效，避免影响Claude API与飞书

## 故障排除指南
- 常见问题与处理
  - Telegram API连接失败：检查token与代理配置；查看日志错误
  - 飞书卡片渲染失败：降级为纯文本帮助或状态卡片
  - 会话列表为空：确认Claude Code历史存在；检查Agent.listSessions支持情况
  - 权限拒绝：检查平台allowedUsers配置
  - 代理不可用：更换代理或关闭代理
- 日志级别与文件
  - 使用CC_LOG_LEVEL与CC_LOG_FILE环境变量调整日志级别与输出文件
  - 日志文件过大时自动轮转

章节来源
- [src/platforms/telegram.ts:395-399](file://src/platforms/telegram.ts#L395-L399)
- [src/platforms/feishu.ts:171-572](file://src/platforms/feishu.ts#L171-L572)
- [src/config/index.ts:226-241](file://src/config/index.ts#L226-L241)
- [src/utils/logger.ts:167-178](file://src/utils/logger.ts#L167-L178)

## 结论
本API参考文档系统性地梳理了Agent/Platform接口、配置体系、消息处理流程与平台特性，提供了类型定义、命令列表、错误处理与最佳实践建议。建议在生产环境中：
- 明确平台与Agent的配置来源与优先级
- 合理设置日志级别与输出位置
- 使用流式输出提升用户体验
- 通过allowedUsers与代理配置保障安全与稳定性

## 附录

### 类型定义与枚举
- AgentEventType：text、tool_use、tool_result、error、done
- PermissionMode：default、acceptEdits、bypassPermissions、plan
- CommandType：clear、mode、model、help、status、new、sessions、stop、dir、skills、switch
- LogLevel：debug、info、warn、error

章节来源
- [src/core/types.ts:3-4](file://src/core/types.ts#L3-L4)
- [src/core/types.ts:16-17](file://src/core/types.ts#L16-L17)
- [src/core/types.ts:208-220](file://src/core/types.ts#L208-L220)
- [src/utils/logger.ts:7-8](file://src/utils/logger.ts#L7-L8)

### 配置选项详解
- agent
  - model：Claude模型名称
  - permissionMode：权限模式
  - systemPrompt：系统提示词配置（preset）
  - settingSources：设置来源数组
- platforms.telegram
  - enabled：是否启用
  - token：Bot Token
  - proxy：代理地址
  - allowedUsers：允许用户ID列表
- platforms.feishu
  - enabled：是否启用
  - appId/appSecret：飞书应用凭证
  - allowedUsers：允许用户open_id列表
- projects：项目数组，包含name、platform、workDir
- logLevel：日志级别

章节来源
- [config.example.jsonc:1-93](file://config.example.jsonc#L1-L93)
- [src/core/types.ts:128-138](file://src/core/types.ts#L128-L138)

### 命令参考
- 会话管理：/new [prompt]、/sessions [page]、/switch <n>、/clear、/stop
- 配置设置：/mode [mode]、/model [model]、/dir [arg]
- 信息查看：/status、/skills、/help

章节来源
- [src/core/command.ts:8-21](file://src/core/command.ts#L8-L21)
- [src/core/command.ts:47-72](file://src/core/command.ts#L47-L72)

### 错误码对照表
- Telegram
  - BotError：统一捕获与记录
  - 编辑失败：忽略“message is not modified”；尝试发送新消息
- 飞书
  - 卡片渲染失败：降级为纯文本卡片
- Agent
  - 查询异常：发送error事件并记录日志

章节来源
- [src/platforms/telegram.ts:395-399](file://src/platforms/telegram.ts#L395-L399)
- [src/platforms/telegram.ts:150-164](file://src/platforms/telegram.ts#L150-L164)
- [src/platforms/feishu.ts:171-572](file://src/platforms/feishu.ts#L171-L572)
- [src/agents/claude.ts:100-109](file://src/agents/claude.ts#L100-L109)

### 版本兼容性
- 依赖版本
  - @anthropic-ai/claude-agent-sdk：^0.2.87
  - @larksuiteoapi/node-sdk：^1.60.0
  - grammy：^1.41.1
  - https-proxy-agent：^8.0.0
  - undici：^7.24.6
- 平台SDK
  - Telegram：grammy
  - 飞书：@larksuiteoapi/node-sdk
- 建议升级策略
  - 保持SDK与Agent SDK版本兼容
  - 注意Telegram API变更与代理配置差异

章节来源
- [package.json:15-26](file://package.json#L15-L26)

### 使用示例与最佳实践
- 启动应用
  - 设置环境变量：CC_LOG_LEVEL、CC_LOG_FILE
  - 配置config.json/.jsonc与~/.claude/settings.json
  - 运行：npm run dev 或 npm start
- 平台配置
  - Telegram：配置token与可选proxy；设置allowedUsers
  - 飞书：配置appId/appSecret；设置allowedUsers
- Agent配置
  - 设置model、permissionMode、systemPrompt、settingSources
- 最佳实践
  - 使用流式输出提升交互体验
  - 合理设置日志级别与文件轮转
  - 通过allowedUsers限制访问范围
  - 使用代理时仅对Telegram生效

章节来源
- [src/index.ts:11-101](file://src/index.ts#L11-L101)
- [src/config/index.ts:188-241](file://src/config/index.ts#L188-L241)
- [config.example.jsonc:1-93](file://config.example.jsonc#L1-L93)