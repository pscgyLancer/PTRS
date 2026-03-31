# Agent接口

<cite>
**本文引用的文件**
- [src/core/types.ts](file://src/core/types.ts)
- [src/agents/claude.ts](file://src/agents/claude.ts)
- [src/core/engine.ts](file://src/core/engine.ts)
- [src/index.ts](file://src/index.ts)
- [src/config/index.ts](file://src/config/index.ts)
- [src/platforms/telegram.ts](file://src/platforms/telegram.ts)
- [src/core/session.ts](file://src/core/session.ts)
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
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)
10. [附录](#附录)

## 简介
本文件为 Agent 接口的完整 API 文档，覆盖：
- Agent 接口的方法签名、参数与返回值定义
- chat 方法的完整调用流程、事件回调机制与会话管理
- 可选方法 clearSession、listSessions、setCwd 的实现要求
- Agent 实现最佳实践、错误处理策略与性能优化建议
- 具体使用示例（通过源码路径指引）

## 项目结构
该项目采用模块化设计，核心围绕 Agent、Engine、Platform 三大抽象展开：
- Agent：负责与大模型交互，提供对话能力与可选的会话管理方法
- Engine：协调平台消息、会话状态、命令解析与 Agent 调用
- Platform：适配不同即时通讯平台的消息收发与交互体验

```mermaid
graph TB
subgraph "应用入口"
IDX["src/index.ts<br/>启动与集成"]
end
subgraph "核心"
ENG["src/core/engine.ts<br/>消息引擎"]
TYP["src/core/types.ts<br/>类型定义"]
SES["src/core/session.ts<br/>会话管理"]
end
subgraph "Agent实现"
CLAUDE["src/agents/claude.ts<br/>ClaudeAgent"]
end
subgraph "平台实现"
TG["src/platforms/telegram.ts<br/>TelegramPlatform"]
end
IDX --> ENG
ENG --> CLAUDE
ENG --> SES
ENG --> TG
CLAUDE --> TYP
TG --> TYP
```

图表来源
- [src/index.ts:1-102](file://src/index.ts#L1-L102)
- [src/core/engine.ts:1-120](file://src/core/engine.ts#L1-L120)
- [src/core/types.ts:28-39](file://src/core/types.ts#L28-L39)
- [src/agents/claude.ts:13-32](file://src/agents/claude.ts#L13-L32)
- [src/platforms/telegram.ts:276-312](file://src/platforms/telegram.ts#L276-L312)

章节来源
- [src/index.ts:1-102](file://src/index.ts#L1-L102)
- [src/core/types.ts:28-39](file://src/core/types.ts#L28-L39)

## 核心组件
- Agent 接口：定义统一的对话能力与可选会话管理方法
- ClaudeAgent：基于 Claude Agent SDK 的具体实现
- Engine：消息处理中枢，负责命令解析、会话管理、事件分发与平台对接
- Platform：抽象平台消息收发与交互体验（Telegram 示例）

章节来源
- [src/core/types.ts:28-39](file://src/core/types.ts#L28-L39)
- [src/agents/claude.ts:13-32](file://src/agents/claude.ts#L13-L32)
- [src/core/engine.ts:21-66](file://src/core/engine.ts#L21-L66)
- [src/platforms/telegram.ts:276-312](file://src/platforms/telegram.ts#L276-L312)

## 架构总览
Agent 与 Engine 的交互流程如下：

```mermaid
sequenceDiagram
participant U as "用户"
participant P as "Platform(示例 : Telegram)"
participant E as "Engine"
participant A as "Agent(ClaudeAgent)"
U->>P : "发送消息"
P->>E : "PlatformMessage"
E->>E : "解析命令/判断会话"
E->>A : "chat(prompt, sessionId, onEvent)"
A-->>E : "事件流 : text/tool_use/error/done"
E->>P : "流式/非流式发送响应"
E->>E : "更新会话sessionId"
E-->>U : "最终结果"
```

图表来源
- [src/core/engine.ts:344-476](file://src/core/engine.ts#L344-L476)
- [src/agents/claude.ts:34-109](file://src/agents/claude.ts#L34-L109)
- [src/platforms/telegram.ts:401-420](file://src/platforms/telegram.ts#L401-L420)

## 详细组件分析

### Agent 接口 API 定义
- 接口名：Agent
- 方法与签名
  - chat(prompt: string, sessionId: string | null, onEvent: (event: AgentEvent) => void): Promise<{ sessionId: string; result: string }>
  - clearSession?(sessionId: string): void
  - listSessions?(ctx?: unknown): Promise<AgentSessionInfo[]>
  - setCwd?(cwd: string): void

- 参数说明
  - prompt: 用户输入的对话内容
  - sessionId: 当前会话 ID；若为空则表示新建会话
  - onEvent: 事件回调函数，接收 AgentEvent 类型事件
  - ctx: listSessions 的上下文参数（可选）

- 返回值定义
  - chat: Promise<{ sessionId: string; result: string }>
    - sessionId: 本次对话使用的 Agent 会话 ID
    - result: Agent 输出的最终文本结果
  - clearSession: void
  - listSessions: Promise<AgentSessionInfo[]>
  - setCwd: void

- AgentEvent 事件类型
  - text: 增量文本片段
  - tool_use: 工具调用开始
  - tool_result: 工具调用结果
  - error: 错误事件
  - done: 对话完成

章节来源
- [src/core/types.ts:28-39](file://src/core/types.ts#L28-L39)
- [src/core/types.ts:3-14](file://src/core/types.ts#L3-L14)

### ClaudeAgent 实现要点
- 名称：claude
- 会话映射：内部维护 sessionId <-> agentSessionId 的映射
- chat 实现
  - 使用 SDK query 发起请求，支持 resume 恢复会话
  - 事件流：system(init) -> assistant(text) -> result(success|error) -> done
  - 提取文本：支持字符串与数组内容，拼接为完整文本
  - 错误处理：捕获异常并发送 error 事件，随后抛出
- 可选方法
  - clearSession：删除会话映射
  - setCwd：更新工作目录
  - listSessions：调用 SDK 列举历史会话并转换为 AgentSessionInfo
- 配置项
  - model、permissionMode、systemPrompt、settingSources、cwd

```mermaid
classDiagram
class Agent {
+name : string
+chat(prompt, sessionId, onEvent) Promise
+clearSession(sessionId) void
+listSessions(ctx) Promise
+setCwd(cwd) void
}
class ClaudeAgent {
+name : "claude"
-config
-sessions
+constructor(config)
+chat(prompt, sessionId, onEvent) Promise
+clearSession(sessionId) void
+listSessions() Promise
+setCwd(cwd) void
+setModel(model) void
+setPermissionMode(mode) void
-extractText(content) string
}
Agent <|.. ClaudeAgent
```

图表来源
- [src/core/types.ts:28-39](file://src/core/types.ts#L28-L39)
- [src/agents/claude.ts:13-164](file://src/agents/claude.ts#L13-L164)

章节来源
- [src/agents/claude.ts:13-164](file://src/agents/claude.ts#L13-L164)

### chat 方法完整调用流程
- Engine 调用 Agent.chat
- Agent 通过 SDK 流式返回事件
- Engine 在 onEvent 中累积文本并根据事件类型处理
- 对话完成后，Engine 更新会话的 agentSessionId，并发送最终结果

```mermaid
sequenceDiagram
participant E as "Engine"
participant A as "ClaudeAgent"
participant S as "SDK(query)"
E->>A : "chat(prompt, sessionId, onEvent)"
A->>S : "query({prompt, options})"
loop 事件流
S-->>A : "事件 : system/init"
A-->>E : "onEvent({type : 'text'|'tool_use'|...})"
E->>E : "累积文本/更新流式输出"
end
S-->>A : "事件 : result(success|error)"
A-->>E : "onEvent({type : 'done', content : result})"
E->>E : "更新会话sessionId"
E-->>E : "发送最终结果"
```

图表来源
- [src/core/engine.ts:398-429](file://src/core/engine.ts#L398-L429)
- [src/agents/claude.ts:34-109](file://src/agents/claude.ts#L34-L109)

章节来源
- [src/core/engine.ts:344-476](file://src/core/engine.ts#L344-L476)
- [src/agents/claude.ts:34-109](file://src/agents/claude.ts#L34-L109)

### 事件回调机制
- 文本增量：type='text'，content 为增量文本
- 工具使用：type='tool_use'，toolName 为工具名
- 工具结果：type='tool_result'，toolResult 为结果
- 错误：type='error'，error 为错误信息
- 完成：type='done'，content 为最终结果

Engine 根据事件类型：
- text：累积文本并更新流式输出
- tool_use：向流式控制器追加工具使用通知或发送提示
- error：向用户发送错误提示
- done：结束流式输出并发送最终结果

章节来源
- [src/core/engine.ts:290-322](file://src/core/engine.ts#L290-L322)
- [src/core/types.ts:3-14](file://src/core/types.ts#L3-L14)

### 会话管理
- 会话存储：SessionManager 提供内存+持久化（~/.ai-im-bridge/sessions.json）
- 会话键：platform:chatId
- 生命周期：
  - getOrCreate：获取或创建会话
  - setAgentSessionId：更新 Agent 会话 ID
  - clear：清空当前会话
  - delete：删除会话
  - getAll/size：查询统计

```mermaid
flowchart TD
Start(["开始"]) --> Get["获取或创建会话"]
Get --> HasAgentId{"已有agentSessionId?"}
HasAgentId -- 是 --> Resume["resume会话"]
HasAgentId -- 否 --> New["新建会话"]
Resume --> Chat["调用Agent.chat"]
New --> Chat
Chat --> Done{"对话完成?"}
Done -- 是 --> Save["更新agentSessionId并保存"]
Save --> End(["结束"])
Done -- 否 --> End
```

图表来源
- [src/core/engine.ts:367-429](file://src/core/engine.ts#L367-L429)
- [src/core/session.ts:87-133](file://src/core/session.ts#L87-L133)

章节来源
- [src/core/session.ts:19-152](file://src/core/session.ts#L19-L152)
- [src/core/engine.ts:367-429](file://src/core/engine.ts#L367-L429)

### 可选方法实现要求
- clearSession(sessionId: string): void
  - 语义：清理指定会话的状态（例如 Agent 内部的会话映射）
  - 实现建议：删除内部映射或缓存，保持幂等
- listSessions(ctx?: unknown): Promise<AgentSessionInfo[]>
  - 语义：列举 Agent 历史会话，返回标准化信息
  - 实现建议：调用底层 SDK 或本地存储，转换为 AgentSessionInfo 数组
- setCwd(cwd: string): void
  - 语义：设置 Agent 工作目录
  - 实现建议：更新 Agent 配置中的 cwd，并同步刷新相关资源（如技能目录）

章节来源
- [src/core/types.ts:36-38](file://src/core/types.ts#L36-L38)
- [src/agents/claude.ts:125-133](file://src/agents/claude.ts#L125-L133)
- [src/agents/claude.ts:145-162](file://src/agents/claude.ts#L145-L162)
- [src/core/engine.ts:78-87](file://src/core/engine.ts#L78-L87)

### Agent 实现最佳实践
- 事件驱动：严格按事件顺序处理 text/tool_use/error/done
- 错误兜底：确保 error 事件被发送，必要时抛出异常
- 会话恢复：当 sessionId 为空时，使用 SDK 返回的新会话 ID
- 文本提取：兼容字符串与数组内容，避免丢失片段
- 幂等性：clearSession/setCwd 应可重复调用且无副作用
- 性能：避免在事件回调中做重 IO；必要时异步处理

章节来源
- [src/agents/claude.ts:34-109](file://src/agents/claude.ts#L34-L109)
- [src/agents/claude.ts:125-133](file://src/agents/claude.ts#L125-L133)
- [src/agents/claude.ts:145-162](file://src/agents/claude.ts#L145-L162)

### 错误处理策略
- Agent 层：捕获 SDK 异常，发送 error 事件并抛出
- Engine 层：在处理消息时捕获异常，向用户发送错误提示并清理资源
- 平台层：对编辑/发送失败进行降级（如 Markdown 解析失败回退纯文本）

章节来源
- [src/agents/claude.ts:101-108](file://src/agents/claude.ts#L101-L108)
- [src/core/engine.ts:281-287](file://src/core/engine.ts#L281-L287)
- [src/platforms/telegram.ts:450-465](file://src/platforms/telegram.ts#L450-L465)

### 性能优化建议
- 事件累积：在 Engine 端累积 text 事件，减少平台端多次更新
- 流式控制：合理设置更新间隔，避免频繁编辑消息
- 会话持久化：SessionManager 使用防抖保存，降低磁盘写入频率
- 并发处理：平台消息处理允许并发（不同 topic 不互相阻塞）

章节来源
- [src/core/engine.ts:394-396](file://src/core/engine.ts#L394-L396)
- [src/core/session.ts:58-62](file://src/core/session.ts#L58-L62)
- [src/platforms/telegram.ts:72-95](file://src/platforms/telegram.ts#L72-L95)

### 使用示例（通过源码路径）
- 创建 Agent 并注入配置
  - [src/index.ts:22-31](file://src/index.ts#L22-L31)
- Engine 处理消息并调用 Agent.chat
  - [src/core/engine.ts:398-415](file://src/core/engine.ts#L398-L415)
- 事件回调处理与流式输出
  - [src/core/engine.ts:290-322](file://src/core/engine.ts#L290-L322)
- 会话管理与持久化
  - [src/core/session.ts:87-133](file://src/core/session.ts#L87-L133)
- 平台集成（Telegram）
  - [src/platforms/telegram.ts:401-420](file://src/platforms/telegram.ts#L401-L420)

## 依赖关系分析
- Agent 依赖
  - ClaudeAgent 依赖 @anthropic-ai/claude-agent-sdk
  - Engine 依赖 SessionManager、SkillRegistry、DirHistory
- 平台依赖
  - Telegram 依赖 grammy、https-proxy-agent
  - 飞书 依赖 @larksuiteoapi/node-sdk

```mermaid
graph LR
CLAUDE["ClaudeAgent"] --> SDK["@anthropic-ai/claude-agent-sdk"]
ENG["Engine"] --> SES["SessionManager"]
ENG --> SK["SkillRegistry"]
ENG --> DH["DirHistory"]
TG["TelegramPlatform"] --> GRAMMY["grammy"]
TG --> PROXY["https-proxy-agent"]
FEI["FeishuPlatform"] --> LARK["@larksuiteoapi/node-sdk"]
```

图表来源
- [package.json:15-21](file://package.json#L15-L21)
- [src/agents/claude.ts:3](file://src/agents/claude.ts#L3)
- [src/platforms/telegram.ts:3](file://src/platforms/telegram.ts#L3)
- [src/platforms/feishu.ts:3](file://src/platforms/feishu.ts#L3)

章节来源
- [package.json:15-21](file://package.json#L15-L21)

## 性能考虑
- 流式更新：合理设置更新间隔，避免频繁编辑消息导致 API 限流
- 会话持久化：使用防抖保存，降低磁盘写入频率
- 并发处理：平台消息处理允许并发（不同 topic 不互相阻塞），提升吞吐
- 文本分割：长文本按平台限制拆分发送，保证用户体验

## 故障排查指南
- Agent chat 抛出异常
  - 检查 SDK 配置与网络连通性
  - 查看 Agent 是否发送了 error 事件
  - 参考：[src/agents/claude.ts:101-108](file://src/agents/claude.ts#L101-L108)
- Engine 处理消息失败
  - 查看日志中的错误堆栈
  - 确认平台配置与权限
  - 参考：[src/core/engine.ts:281-287](file://src/core/engine.ts#L281-L287)
- 平台发送失败
  - Markdown 解析失败时自动降级为纯文本
  - 参考：[src/platforms/telegram.ts:450-465](file://src/platforms/telegram.ts#L450-L465)
- 会话持久化失败
  - 检查 ~/.ai-im-bridge 目录权限
  - 参考：[src/core/session.ts:65-84](file://src/core/session.ts#L65-L84)

章节来源
- [src/agents/claude.ts:101-108](file://src/agents/claude.ts#L101-L108)
- [src/core/engine.ts:281-287](file://src/core/engine.ts#L281-L287)
- [src/platforms/telegram.ts:450-465](file://src/platforms/telegram.ts#L450-L465)
- [src/core/session.ts:65-84](file://src/core/session.ts#L65-L84)

## 结论
Agent 接口提供了统一的对话能力与可选的会话管理方法。ClaudeAgent 作为默认实现，结合 Engine 的事件驱动与会话管理，能够稳定地支撑多平台即时通讯场景。遵循本文的最佳实践与错误处理策略，可获得更好的稳定性与性能表现。

## 附录
- 配置加载与环境变量映射
  - [src/config/index.ts:55-136](file://src/config/index.ts#L55-L136)
- Agent 事件与会话信息类型定义
  - [src/core/types.ts:3-14](file://src/core/types.ts#L3-L14)
  - [src/core/types.ts:150-156](file://src/core/types.ts#L150-L156)