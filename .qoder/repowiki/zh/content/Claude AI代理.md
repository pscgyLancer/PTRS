# Claude AI代理

<cite>
**本文引用的文件**
- [src/index.ts](file://src/index.ts)
- [src/agents/claude.ts](file://src/agents/claude.ts)
- [src/core/engine.ts](file://src/core/engine.ts)
- [src/core/skill.ts](file://src/core/skill.ts)
- [src/core/types.ts](file://src/core/types.ts)
- [src/core/session.ts](file://src/core/session.ts)
- [src/core/command.ts](file://src/core/command.ts)
- [src/platforms/telegram.ts](file://src/platforms/telegram.ts)
- [src/platforms/feishu.ts](file://src/platforms/feishu.ts)
- [src/config/index.ts](file://src/config/index.ts)
- [src/utils/logger.ts](file://src/utils/logger.ts)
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
本项目是一个基于 Claude Code 的多平台即时通讯桥接系统，支持 Telegram 与飞书（Feishu）。其核心目标是通过统一的消息引擎与平台适配层，将用户的聊天消息路由至 Claude Agent，并将 Agent 的响应以流式方式返回给用户；同时提供命令系统、会话管理、技能（Skills）扩展与权限模式控制，便于在不同 IM 平台间无缝使用 AI 能力。

## 项目结构
项目采用模块化组织，核心分为以下层次：
- 入口与配置：应用启动、配置加载与平台初始化
- 核心引擎：消息路由、命令解析、会话管理、技能注册与执行、与 Agent 的交互
- 平台适配：Telegram 与飞书的接入与消息编排
- 工具与日志：通用日志工具与类型定义
- 依赖：Claude Agent SDK、Grammy（Telegram）、Lark SDK（飞书）

```mermaid
graph TB
subgraph "应用入口"
IDX["src/index.ts<br/>应用启动与平台初始化"]
CFG["src/config/index.ts<br/>配置加载与合并"]
end
subgraph "核心引擎"
ENG["src/core/engine.ts<br/>消息处理与路由"]
SES["src/core/session.ts<br/>会话管理"]
SKL["src/core/skill.ts<br/>技能注册与解析"]
CMD["src/core/command.ts<br/>命令解析"]
TYP["src/core/types.ts<br/>类型与接口"]
end
subgraph "平台适配"
TGL["src/platforms/telegram.ts<br/>Telegram 平台"]
FS["src/platforms/feishu.ts<br/>飞书平台"]
end
subgraph "AI代理"
CLAUDE["src/agents/claude.ts<br/>Claude Agent"]
end
subgraph "工具"
LOG["src/utils/logger.ts<br/>日志工具"]
end
IDX --> CFG
IDX --> ENG
IDX --> TGL
IDX --> FS
ENG --> SES
ENG --> SKL
ENG --> CMD
ENG --> CLAUDE
TGL --> ENG
FS --> ENG
CLAUDE --> ENG
LOG -.-> IDX
LOG -.-> ENG
LOG -.-> TGL
LOG -.-> FS
```

**图表来源**
- [src/index.ts:11-102](file://src/index.ts#L11-L102)
- [src/config/index.ts:188-242](file://src/config/index.ts#L188-L242)
- [src/core/engine.ts:20-66](file://src/core/engine.ts#L20-L66)
- [src/core/session.ts:20-152](file://src/core/session.ts#L20-L152)
- [src/core/skill.ts:16-85](file://src/core/skill.ts#L16-L85)
- [src/core/command.ts:23-72](file://src/core/command.ts#L23-L72)
- [src/platforms/telegram.ts:275-610](file://src/platforms/telegram.ts#L275-L610)
- [src/platforms/feishu.ts:1-800](file://src/platforms/feishu.ts#L1-L800)
- [src/agents/claude.ts:12-164](file://src/agents/claude.ts#L12-L164)
- [src/utils/logger.ts:35-178](file://src/utils/logger.ts#L35-L178)

**章节来源**
- [src/index.ts:11-102](file://src/index.ts#L11-L102)
- [src/config/index.ts:188-242](file://src/config/index.ts#L188-L242)

## 核心组件
- 应用入口与平台初始化：负责加载配置、创建 Claude Agent、初始化各平台、注入卡片数据提供者、启动平台监听并统一交由引擎处理消息。
- 消息引擎：统一处理平台消息、命令解析、会话管理、技能调用、与 Agent 的交互与事件分发、流式输出与错误处理。
- Claude Agent：封装 Claude Code SDK 的查询接口，支持流式事件、会话恢复、权限模式与系统提示配置。
- 技能系统：扫描项目与全局目录下的 SKILL.md，构建技能注册表，支持按名称解析与构建调用提示。
- 会话管理：内存+持久化存储，支持按平台与聊天 ID 维度管理会话，记录 Agent 会话 ID 与时间戳。
- 平台适配：Telegram 与飞书分别实现消息收发、流式输出、表情反应、帮助菜单/卡片、回调处理等能力。
- 配置系统：支持从 Claude Code 设置文件与项目配置文件加载，合并默认配置，支持环境变量替换与日志级别设置。
- 日志工具：支持终端彩色输出与文件落盘、按大小轮转。

**章节来源**
- [src/index.ts:22-82](file://src/index.ts#L22-L82)
- [src/core/engine.ts:173-288](file://src/core/engine.ts#L173-L288)
- [src/agents/claude.ts:12-164](file://src/agents/claude.ts#L12-L164)
- [src/core/skill.ts:16-85](file://src/core/skill.ts#L16-L85)
- [src/core/session.ts:20-152](file://src/core/session.ts#L20-L152)
- [src/platforms/telegram.ts:275-610](file://src/platforms/telegram.ts#L275-L610)
- [src/platforms/feishu.ts:1-800](file://src/platforms/feishu.ts#L1-L800)
- [src/config/index.ts:188-242](file://src/config/index.ts#L188-L242)
- [src/utils/logger.ts:35-178](file://src/utils/logger.ts#L35-L178)

## 架构总览
系统采用“平台-引擎-代理-技能”的分层设计，平台负责消息接入与 UI 呈现，引擎负责业务编排与状态管理，代理负责与 Claude 的对话与事件，技能负责扩展命令式能力。

```mermaid
graph TB
subgraph "平台层"
T["Telegram 平台"]
F["飞书平台"]
end
subgraph "引擎层"
E["Engine<br/>消息处理/命令/会话/技能"]
end
subgraph "代理层"
A["Claude Agent"]
end
subgraph "技能层"
R["SkillRegistry<br/>扫描/解析/缓存"]
end
T --> E
F --> E
E --> A
E --> R
```

**图表来源**
- [src/platforms/telegram.ts:275-610](file://src/platforms/telegram.ts#L275-L610)
- [src/platforms/feishu.ts:1-800](file://src/platforms/feishu.ts#L1-L800)
- [src/core/engine.ts:173-288](file://src/core/engine.ts#L173-L288)
- [src/agents/claude.ts:12-164](file://src/agents/claude.ts#L12-L164)
- [src/core/skill.ts:16-85](file://src/core/skill.ts#L16-L85)

## 详细组件分析

### Claude Agent 实现原理
- 初始化：接收模型、权限模式、系统提示、设置来源与工作目录等配置，记录日志。
- 对话处理：通过 SDK 查询接口发起对话，异步遍历事件流，按事件类型分发：
  - system/init：记录新会话 ID
  - assistant：提取文本增量，累积并回调上抛
  - result/success：记录最终结果，回调完成事件
  - error：捕获异常并回调错误事件
- 会话管理：内部维护 agentSessionId -> sessionId 的映射；提供清会话、设置工作目录、模型与权限模式等方法；支持列出 Claude Code 历史会话。
- 文本提取：兼容字符串与数组内容，过滤出文本块并拼接。

```mermaid
sequenceDiagram
participant P as "平台"
participant E as "Engine"
participant C as "ClaudeAgent"
participant S as "Claude SDK"
P->>E : "收到消息"
E->>C : "chat(prompt, sessionId, onEvent)"
C->>S : "query({...})"
loop "事件流"
S-->>C : "事件(system/assistant/result/error)"
C-->>E : "onEvent({type, content, ...})"
E-->>P : "流式更新/最终结果"
end
C-->>E : "返回 {sessionId, result}"
E-->>P : "结束并清理"
```

**图表来源**
- [src/core/engine.ts:344-476](file://src/core/engine.ts#L344-L476)
- [src/agents/claude.ts:34-109](file://src/agents/claude.ts#L34-L109)

**章节来源**
- [src/agents/claude.ts:12-164](file://src/agents/claude.ts#L12-L164)

### 对话处理流程与上下文管理
- 消息入口：平台将消息封装为 PlatformMessage，交由引擎处理。
- 权限与白名单：根据平台配置检查用户是否允许访问。
- 卡片内命令与回调：识别 card-act、card-nav、callback 前缀，分别执行卡片动作或帮助菜单切换。
- 命令解析：解析以“/”开头的命令，分派到对应处理分支。
- 技能调用：若消息以“/”开头且非内置命令，则解析为技能名，构建调用提示后复用普通对话流程。
- 会话状态：通过 SessionManager 获取或创建会话，记录 Agent 会话 ID；支持停止对话、表情反应与“正在输入”提示。
- 流式输出：若平台支持流式发送，使用 StreamingController 逐步更新；否则一次性发送。
- 结果汇总：优先使用累积文本，最终发送并清理表情反应。

```mermaid
flowchart TD
Start(["进入 handleMessage"]) --> CheckPlat["检查平台是否存在"]
CheckPlat --> |否| End(["结束"])
CheckPlat --> |是| CheckUser["检查用户权限"]
CheckUser --> |拒绝| End
CheckUser --> |通过| CardAct["识别卡片内命令前缀"]
CardAct --> |是| ExecAct["执行卡片动作"] --> End
CardAct --> |否| Nav["识别卡片导航前缀"]
Nav --> |是| End
Nav --> |否| Callback["识别回调前缀"]
Callback --> |是| ParseCB["解析回调命令/帮助分组/快捷命令"] --> |执行命令| End
Callback --> |否| ParseCmd["解析普通命令"]
ParseCmd --> |是| ExecCmd["执行命令"] --> End
ParseCmd --> |否| Skill["检测技能调用"]
Skill --> |是| HandleSkill["构建技能提示并复用对话流程"] --> End
Skill --> |否| Active["检查是否已有进行中的对话"]
Active --> |是| Warn["提示等待或 /stop"] --> End
Active --> |否| Chat["进入对话流程"]
Chat --> End
```

**图表来源**
- [src/core/engine.ts:173-288](file://src/core/engine.ts#L173-L288)
- [src/core/engine.ts:344-476](file://src/core/engine.ts#L344-L476)
- [src/core/engine.ts:324-342](file://src/core/engine.ts#L324-L342)

**章节来源**
- [src/core/engine.ts:173-288](file://src/core/engine.ts#L173-L288)
- [src/core/engine.ts:344-476](file://src/core/engine.ts#L344-L476)

### 技能注册与执行流程
- 目录扫描：项目级与全局 .claude/skills 目录，缓存扫描结果，去重（大小写与连字符归一化）。
- 解析规则：读取 SKILL.md，解析 YAML Frontmatter，提取 name/description/prompt，若无描述则取首行。
- 名称匹配：按名称大小写与连字符归一化匹配。
- 调用提示：构建包含技能名称、描述、指令与参数的提示词，作为用户消息交给 Agent。
- 列表卡片：引擎聚合内置工具与项目/全局技能，供飞书卡片展示。

```mermaid
sequenceDiagram
participant U as "用户"
participant E as "Engine"
participant R as "SkillRegistry"
participant A as "ClaudeAgent"
U->>E : "/skillName arg..."
E->>R : "resolve(name)"
R-->>E : "Skill 或 null"
alt "找到技能"
E->>E : "buildSkillInvocationPrompt(skill, args)"
E->>A : "chat(prompt, sessionId, onEvent)"
A-->>E : "事件流(text/tool_use/error/done)"
E-->>U : "流式/最终结果"
else "未找到技能"
E-->>U : "提示技能不存在"
end
```

**图表来源**
- [src/core/skill.ts:63-85](file://src/core/skill.ts#L63-L85)
- [src/core/skill.ts:163-181](file://src/core/skill.ts#L163-L181)
- [src/core/engine.ts:324-342](file://src/core/engine.ts#L324-L342)

**章节来源**
- [src/core/skill.ts:16-181](file://src/core/skill.ts#L16-L181)
- [src/core/engine.ts:324-342](file://src/core/engine.ts#L324-L342)

### 会话状态管理
- 会话键：platform:chatId，支持跨平台隔离。
- 生命周期：创建、获取/创建、更新 Agent 会话 ID、清除、删除、持久化。
- 持久化策略：内存 Map + JSON 文件，写入防抖（1s），保证一致性与性能。
- 与引擎协作：引擎在对话开始时获取会话，在结束时更新 Agent 会话 ID 并清理表情反应。

```mermaid
classDiagram
class SessionManager {
-Map~string, Session~ sessions
-string persistPath
+getOrCreate(platform, chatId, projectId) Session
+get(platform, chatId) Session
+setAgentSessionId(platform, chatId, agentSessionId) void
+clear(platform, chatId) void
+delete(platform, chatId) boolean
+getAll() Session[]
+size number
}
class Session {
+string chatId
+string platform
+string projectId
+string agentSessionId
+Date createdAt
+Date updatedAt
}
SessionManager --> Session : "管理"
```

**图表来源**
- [src/core/session.ts:20-152](file://src/core/session.ts#L20-L152)

**章节来源**
- [src/core/session.ts:20-152](file://src/core/session.ts#L20-L152)
- [src/core/engine.ts:367-428](file://src/core/engine.ts#L367-L428)

### 平台集成与数据交换协议
- Telegram 平台
  - 支持长轮询、回调查询、InlineKeyboard、表情反应、正在输入、Markdown/HTML 渲染。
  - 流式控制器：按固定间隔更新，支持多消息拼接与长度截断。
  - 帮助菜单：交互式 InlineKeyboard 分组与快捷命令。
- 飞书平台
  - 原生卡片：帮助卡片、状态卡片、目录卡片、会话列表卡片、技能列表卡片。
  - 数据提供者：引擎注入 getDirCardData/getStatusCardData/getSessionListCardData/getSkillsCardData。
  - 回调协议：nav:/ 与 act:/ 前缀区分导航与执行动作。
- 协议要点
  - 平台消息：PlatformMessage 包含 platform/chatId/userId/content/messageId/isCallback 等字段。
  - 流式接口：StreamingController.update/update/appendToolUse/end。
  - 卡片数据：DirCardData/StatusCardData/SessionListCardData/SkillsCardData。

```mermaid
sequenceDiagram
participant Eng as "Engine"
participant Plat as "平台(任一)"
participant Card as "卡片数据提供者"
Eng->>Plat : "sendCommandCard / sendHelpCard / sendHelpMenu"
Plat-->>Eng : "返回是否已原生处理"
Eng->>Card : "getDirCardData / getStatusCardData / getSessionListCardData / getSkillsCardData"
Card-->>Eng : "卡片数据"
Eng->>Plat : "发送卡片/菜单"
```

**图表来源**
- [src/core/engine.ts:94-171](file://src/core/engine.ts#L94-L171)
- [src/platforms/telegram.ts:468-527](file://src/platforms/telegram.ts#L468-L527)
- [src/platforms/feishu.ts:1-800](file://src/platforms/feishu.ts#L1-L800)

**章节来源**
- [src/platforms/telegram.ts:275-610](file://src/platforms/telegram.ts#L275-L610)
- [src/platforms/feishu.ts:1-800](file://src/platforms/feishu.ts#L1-L800)
- [src/core/engine.ts:94-171](file://src/core/engine.ts#L94-L171)

### 配置加载与环境变量
- 加载顺序：Claude Code 设置 → 项目配置（支持 .json/.jsonc，后者支持注释与尾随逗号） → 合并默认配置。
- 环境变量：支持 Claude Code 环境变量映射（如 ANTHROPIC_AUTH_TOKEN → ANTHROPIC_API_KEY），并对配置中的占位符进行替换。
- 日志级别：从配置中读取并设置全局日志等级。

**章节来源**
- [src/config/index.ts:188-242](file://src/config/index.ts#L188-L242)

## 依赖关系分析
- 外部依赖
  - @anthropic-ai/claude-agent-sdk：Claude Agent 查询与事件流
  - grammy：Telegram 接入与长轮询
  - @larksuiteoapi/node-sdk：飞书卡片与消息
  - https-proxy-agent：代理支持
- 内部模块耦合
  - Engine 依赖 Agent、Platform、SkillRegistry、SessionManager、Command、Logger
  - ClaudeAgent 依赖 SDK 与 Logger
  - 平台实现依赖各自 SDK 与 Engine 的回调接口

```mermaid
graph LR
Pkg["package.json 依赖声明"]
SDK["@anthropic-ai/claude-agent-sdk"]
GRM["grammy"]
LSKY["@larksuiteoapi/node-sdk"]
PROXY["https-proxy-agent"]
Pkg --> SDK
Pkg --> GRM
Pkg --> LSKY
Pkg --> PROXY
```

**图表来源**
- [package.json:15-27](file://package.json#L15-L27)

**章节来源**
- [package.json:15-27](file://package.json#L15-L27)

## 性能考量
- 会话持久化防抖：写入延迟 1s，减少频繁 IO。
- 流式输出节流：Telegram 流式控制器按固定间隔更新，避免频繁编辑导致的 API 限流。
- 消息长度控制：长文本拆分发送，避免超出平台限制。
- 缓存策略：技能注册表缓存扫描结果，避免重复读取目录。
- 并发处理：平台消息处理不阻塞，支持多话题并发。

## 故障排查指南
- 无平台配置：启动时若未启用任何平台，会记录错误并退出。
- 平台连接失败：Telegram API 连接失败会记录错误并抛出异常。
- 权限不足：平台配置中存在 allowedUsers 时，非白名单用户会被拒绝。
- 会话冲突：同一聊天正在进行对话时，提示等待或使用 /stop 停止。
- Agent 错误：捕获 Agent 事件中的 error 事件并反馈给用户，同时清理表情反应。
- 日志定位：通过 CC_LOG_LEVEL/CC_LOG_FILE 控制日志级别与文件位置，便于问题追踪。

**章节来源**
- [src/index.ts:50-53](file://src/index.ts#L50-L53)
- [src/platforms/telegram.ts:405-420](file://src/platforms/telegram.ts#L405-L420)
- [src/core/engine.ts:189-195](file://src/core/engine.ts#L189-L195)
- [src/core/engine.ts:271-277](file://src/core/engine.ts#L271-L277)
- [src/core/engine.ts:313-317](file://src/core/engine.ts#L313-L317)
- [src/utils/logger.ts:167-178](file://src/utils/logger.ts#L167-L178)

## 结论
本系统通过清晰的分层与模块化设计，实现了对多平台 IM 的统一接入与对 Claude Agent 的高效编排。其命令系统、会话管理、技能扩展与流式输出能力，使得用户能够在不同平台上获得一致且高效的 AI 对话体验。建议在生产环境中结合日志与监控，持续优化流式节流与缓存策略，以提升用户体验与系统稳定性。

## 附录

### 扩展自定义技能步骤
- 在项目根目录或用户主目录的 .claude/skills 下创建技能目录，目录名为技能名。
- 在该目录下创建 SKILL.md，使用 YAML Frontmatter 定义 name/description 等元信息，正文为技能指令。
- 重启或刷新技能缓存后，即可通过 /技能名 参数调用。

**章节来源**
- [src/core/skill.ts:75-84](file://src/core/skill.ts#L75-L84)
- [src/core/skill.ts:87-122](file://src/core/skill.ts#L87-L122)

### 处理不同 AI 响应类型的建议
- 文本增量：通过 onEvent('text') 累积并流式更新，适合长回答与逐步输出。
- 工具使用：onEvent('tool_use') 可在支持的平台以卡片或消息提示工具名称。
- 错误处理：onEvent('error') 统一上报并清理资源，避免状态残留。
- 完成事件：onEvent('done') 作为最终结果的信号，用于结束流式与清理 UI。

**章节来源**
- [src/agents/claude.ts:58-93](file://src/agents/claude.ts#L58-L93)
- [src/core/engine.ts:290-322](file://src/core/engine.ts#L290-L322)

### 管理对话上下文的最佳实践
- 使用 /new 创建新会话并可选地传入初始提示，快速进入主题。
- 使用 /sessions 与 /switch 切换历史会话，保持上下文连续性。
- 使用 /stop 中断长时间生成，避免资源占用。
- 使用 /clear 清除当前会话，重新开始。

**章节来源**
- [src/core/engine.ts:512-625](file://src/core/engine.ts#L512-L625)

### 与 Engine 核心系统的集成方式
- 平台侧：实现 Platform 接口，提供 start/send/sendStreaming/react/indicateTyping 等能力，并在 setCardDataProvider 中注入数据提供者。
- 引擎侧：通过 EngineConfig 注入 agents 与 platforms，统一处理消息、命令与技能；通过 SessionManager 维护会话状态；通过 SkillRegistry 管理技能。
- 数据交换：以 PlatformMessage 为载体，以 AgentEvent 为事件协议，以 StreamingController 为流式输出协议。

**章节来源**
- [src/core/types.ts:28-80](file://src/core/types.ts#L28-L80)
- [src/core/types.ts:41-51](file://src/core/types.ts#L41-L51)
- [src/core/types.ts:53-59](file://src/core/types.ts#L53-L59)
- [src/core/engine.ts:13-18](file://src/core/engine.ts#L13-L18)