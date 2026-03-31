# Engine引擎核心

<cite>
**本文引用的文件**
- [engine.ts](file://src/core/engine.ts)
- [types.ts](file://src/core/types.ts)
- [session.ts](file://src/core/session.ts)
- [command.ts](file://src/core/command.ts)
- [skill.ts](file://src/core/skill.ts)
- [config/index.ts](file://src/config/index.ts)
- [telegram.ts](file://src/platforms/telegram.ts)
- [feishu.ts](file://src/platforms/feishu.ts)
- [claude.ts](file://src/agents/claude.ts)
- [logger.ts](file://src/utils/logger.ts)
- [index.ts](file://src/index.ts)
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
本文件面向Engine引擎核心，系统性阐述其架构设计、初始化流程、消息路由算法、平台适配器管理、Agent集成机制与会话生命周期管理。文档同时覆盖EngineConfig配置结构、私有方法设计与公共API接口，并解释异步消息处理流程、错误处理机制、性能监控与资源管理策略。文末提供扩展Engine功能、自定义消息处理器与集成新平台适配器的具体实践建议与代码片段路径。

## 项目结构
项目采用“核心层+平台层+Agent层+工具层”的分层组织方式：
- 核心层：Engine、SessionManager、Command、Skill、Types
- 平台层：Telegram、飞书（Lark）平台适配器
- Agent层：Claude Agent
- 工具层：日志、配置加载

```mermaid
graph TB
subgraph "应用入口"
IDX["src/index.ts"]
end
subgraph "核心层"
ENG["src/core/engine.ts"]
SES["src/core/session.ts"]
CMD["src/core/command.ts"]
SKL["src/core/skill.ts"]
TYP["src/core/types.ts"]
end
subgraph "平台层"
TEL["src/platforms/telegram.ts"]
LAR["src/platforms/feishu.ts"]
end
subgraph "Agent层"
CLD["src/agents/claude.ts"]
end
subgraph "工具层"
LOG["src/utils/logger.ts"]
CFG["src/config/index.ts"]
end
IDX --> ENG
ENG --> SES
ENG --> CMD
ENG --> SKL
ENG --> TYP
ENG --> TEL
ENG --> LAR
ENG --> CLD
IDX --> CFG
IDX --> LOG
```

图表来源
- [index.ts:11-102](file://src/index.ts#L11-L102)
- [engine.ts:21-66](file://src/core/engine.ts#L21-L66)
- [session.ts:20-30](file://src/core/session.ts#L20-L30)
- [command.ts:24-45](file://src/core/command.ts#L24-L45)
- [skill.ts:17-26](file://src/core/skill.ts#L17-L26)
- [telegram.ts:276-420](file://src/platforms/telegram.ts#L276-L420)
- [feishu.ts:1-100](file://src/platforms/feishu.ts#L1-L100)
- [claude.ts:13-32](file://src/agents/claude.ts#L13-L32)
- [logger.ts:36-50](file://src/utils/logger.ts#L36-L50)
- [config/index.ts:189-242](file://src/config/index.ts#L189-L242)

章节来源
- [index.ts:11-102](file://src/index.ts#L11-L102)
- [engine.ts:21-66](file://src/core/engine.ts#L21-L66)

## 核心组件
- Engine：消息路由中枢，负责平台消息接入、命令解析、会话管理、Agent调用、流式输出与错误处理。
- SessionManager：会话持久化与内存管理，支持按平台+聊天ID维度存储与恢复。
- Command：命令解析与帮助文本生成。
- SkillRegistry：技能扫描与解析，支持项目级与全局技能目录。
- Types：统一的接口与类型定义，包括Agent、Platform、消息、流式控制器等。
- 平台适配器：TelegramPlatform、FeishuPlatform，实现跨平台消息收发与卡片能力。
- ClaudeAgent：基于Claude SDK的Agent实现，支持会话恢复、权限模式与工作目录。
- Logger：可配置的日志系统，支持文件轮转与级别控制。
- Config：配置加载与合并，支持JSON/JSONC、环境变量替换与Claude Code设置集成。

章节来源
- [engine.ts:21-66](file://src/core/engine.ts#L21-L66)
- [session.ts:20-30](file://src/core/session.ts#L20-L30)
- [command.ts:24-45](file://src/core/command.ts#L24-L45)
- [skill.ts:17-26](file://src/core/skill.ts#L17-L26)
- [types.ts:28-80](file://src/core/types.ts#L28-L80)
- [telegram.ts:276-420](file://src/platforms/telegram.ts#L276-L420)
- [feishu.ts:1-100](file://src/platforms/feishu.ts#L1-L100)
- [claude.ts:13-32](file://src/agents/claude.ts#L13-L32)
- [logger.ts:36-50](file://src/utils/logger.ts#L36-L50)
- [config/index.ts:189-242](file://src/config/index.ts#L189-L242)

## 架构总览
Engine通过平台适配器接收消息，经过命令解析与权限校验后，进入消息路由算法。根据消息类型（命令、回调、技能调用、普通对话），分别进入相应处理分支。对于普通对话，Engine创建或复用会话，调用Agent进行推理，期间通过流式控制器向平台推送增量文本与工具使用提示，最终完成会话更新与资源清理。

```mermaid
sequenceDiagram
participant Plat as "平台适配器"
participant Eng as "Engine"
participant Cmd as "Command"
participant Sess as "SessionManager"
participant Skl as "SkillRegistry"
participant Agt as "ClaudeAgent"
participant Log as "Logger"
Plat->>Eng : "handleMessage(msg)"
Eng->>Eng : "权限校验/回调/卡片命令处理"
Eng->>Cmd : "parseCommand(msg.content)"
Cmd-->>Eng : "ParsedCommand"
alt "是命令"
Eng->>Eng : "executeCommand()"
else "是技能调用"
Eng->>Skl : "resolve(skillName)"
Skl-->>Eng : "Skill"
Eng->>Eng : "buildSkillInvocationPrompt()"
Eng->>Eng : "processChat()"
else "普通对话"
Eng->>Sess : "getOrCreate()"
Eng->>Plat : "indicateTyping()/react()"
Eng->>Agt : "chat(prompt, sessionId, onEvent)"
Agt-->>Eng : "事件(text/tool_use/error/done)"
Eng->>Plat : "sendStreaming/update/end"
Eng->>Sess : "setAgentSessionId()"
end
Eng->>Log : "记录日志/错误处理"
```

图表来源
- [engine.ts:174-288](file://src/core/engine.ts#L174-L288)
- [engine.ts:478-739](file://src/core/engine.ts#L478-L739)
- [engine.ts:344-476](file://src/core/engine.ts#L344-L476)
- [command.ts:24-45](file://src/core/command.ts#L24-L45)
- [session.ts:87-106](file://src/core/session.ts#L87-L106)
- [skill.ts:63-68](file://src/core/skill.ts#L63-L68)
- [claude.ts:34-109](file://src/agents/claude.ts#L34-L109)
- [telegram.ts:555-567](file://src/platforms/telegram.ts#L555-L567)

## 详细组件分析

### Engine类：架构设计与初始化
- 职责边界清晰：消息路由、命令处理、会话管理、Agent事件处理、技能调用、卡片数据提供。
- 关键成员：
  - sessions：会话管理器
  - agents/platforms：注册的Agent与平台集合
  - appConfig/currentMode/currentModel/currentWorkDir/baseWorkDir：应用配置与运行态
  - dirHistory：目录历史管理
  - activeChats：活跃对话集合（去重与停止控制）
  - skills：技能注册表
  - startTime：启动时间
- 初始化流程：
  - 构造SessionManager
  - 从配置读取agent与platforms
  - 初始化权限模式与模型
  - 基于项目配置设置baseWorkDir并读取目录历史
  - 初始化SkillRegistry并设置项目级与全局技能目录
  - 初始化activeChats与startTime
  - 记录初始化日志

章节来源
- [engine.ts:21-66](file://src/core/engine.ts#L21-L66)
- [engine.ts:69-76](file://src/core/engine.ts#L69-L76)
- [engine.ts:79-87](file://src/core/engine.ts#L79-L87)
- [engine.ts:89-92](file://src/core/engine.ts#L89-L92)

### 消息路由算法
- 入口：handleMessage(msg)
- 路由步骤：
  1) 平台校验与权限校验（allowedUsers）
  2) 卡片内动作命令（[card-act]）：直接执行，不发送响应
  3) 卡片导航命令（[card-nav]）：记录，不发送响应
  4) 回调命令（[callback]）：解析help:xxx与act:/xxx；若为命令则执行；否则去除标记继续处理
  5) 命令解析：parseCommand；命中命令则executeCommand
  6) 技能调用：以/开头且非内置命令，resolve并构建提示后复用processChat
  7) 活跃对话检查：若activeChats存在则提示等待或停止
  8) 普通对话：processChat
  9) 异常捕获：记录错误并反馈平台

```mermaid
flowchart TD
Start(["收到消息"]) --> CheckPlat["校验平台"]
CheckPlat --> |未知平台| DenyPlat["记录错误并返回"]
CheckPlat --> |已知平台| CheckPerm["权限校验"]
CheckPerm --> |无权限| DenyPerm["发送无权限提示并返回"]
CheckPerm --> |有权限| CheckCardAct{"[card-act]?"}
CheckCardAct --> |是| ExecCardAct["执行卡片内命令<br/>不发送响应"] --> End
CheckCardAct --> |否| CheckCardNav{"[card-nav]?"}
CheckCardNav --> |是| RecordNav["记录导航命令"] --> End
CheckCardNav --> |否| CheckCallback{"[callback]?"}
CheckCallback --> |是| ParseCallback["解析回调内容"]
ParseCallback --> IsHelp{"help:xxx?"}
IsHelp --> |是| SendHelp["平台发送帮助菜单"] --> End
IsHelp --> |否| IsAct{"act:/xxx?"}
IsAct --> |是| ExecCmd["执行命令"] --> End
IsAct --> |否| StripCB["去除callback标记"] --> Next
CheckCallback --> |否| Next["继续"]
Next --> IsCmd{"是否命令?"}
IsCmd --> |是| ExecCmd
IsCmd --> |否| IsSkill{"/开头且非内置?"}
IsSkill --> |是| HandleSkill["构建技能提示并processChat"] --> End
IsSkill --> |否| CheckActive{"是否活跃对话?"}
CheckActive --> |是| WarnActive["提示等待或停止"] --> End
CheckActive --> |否| ProcChat["processChat"] --> End
DenyPlat --> End(["结束"])
DenyPerm --> End
```

图表来源
- [engine.ts:174-288](file://src/core/engine.ts#L174-L288)
- [command.ts:24-45](file://src/core/command.ts#L24-L45)

章节来源
- [engine.ts:174-288](file://src/core/engine.ts#L174-L288)

### 平台适配器管理
- 统一接口：Platform
  - start(handler)：启动平台并注入消息处理器
  - send/editMessage：发送/编辑消息
  - sendStreaming：流式发送控制器
  - sendHelpCard/sendHelpMenu：帮助卡片/菜单
  - react/unreact/indicateTyping：交互与输入提示
  - setCardDataProvider：设置卡片数据提供者
- TelegramPlatform
  - 长轮询(long polling)监听消息与回调
  - InlineKeyboard构建与回调处理
  - TelegramStreamingController：多消息、限长分割、打字机效果
  - 支持论坛topic隔离（chatId:threadId）
- FeishuPlatform
  - 帮助卡片、状态卡片、会话列表卡片、技能卡片等原生卡片
  - 通过setCardDataProvider与Engine联动

章节来源
- [types.ts:62-80](file://src/core/types.ts#L62-L80)
- [telegram.ts:276-420](file://src/platforms/telegram.ts#L276-L420)
- [telegram.ts:555-567](file://src/platforms/telegram.ts#L555-L567)
- [feishu.ts:1-100](file://src/platforms/feishu.ts#L1-L100)

### Agent集成机制
- Agent接口：chat/onEvent/clearSession/listSessions/setCwd
- ClaudeAgent实现：
  - 使用@anthropic-ai/claude-agent-sdk进行流式查询
  - 支持resume会话、权限模式、系统提示、设置来源与工作目录
  - 事件驱动：text/tool_use/result/done/error
  - listSessions：基于SDK列出Claude Code会话

章节来源
- [types.ts:28-39](file://src/core/types.ts#L28-L39)
- [claude.ts:13-32](file://src/agents/claude.ts#L13-L32)
- [claude.ts:34-109](file://src/agents/claude.ts#L34-L109)
- [claude.ts:146-162](file://src/agents/claude.ts#L146-L162)

### 会话生命周期管理
- SessionManager
  - 内存Map存储，键为platform:chatId
  - 持久化：home目录下sessions.json，防抖保存
  - 操作：getOrCreate/get/setAgentSessionId/clear/delete/getAll/size
- Engine会话控制
  - activeChats：防止并发对话冲突
  - processChat：输入提示、表情反应、流式输出、最终结果、资源清理
  - stop命令：标记activeChats并提前退出事件循环

```mermaid
stateDiagram-v2
[*] --> 未激活
未激活 --> 输入中 : "收到消息"
输入中 --> 流式输出 : "开始流式"
流式输出 --> 已结束 : "done事件"
流式输出 --> 已停止 : "用户stop"
已停止 --> 未激活 : "清理activeChats"
已结束 --> 未激活 : "清理activeChats"
```

图表来源
- [engine.ts:344-476](file://src/core/engine.ts#L344-L476)
- [session.ts:87-133](file://src/core/session.ts#L87-L133)

章节来源
- [session.ts:20-30](file://src/core/session.ts#L20-L30)
- [session.ts:87-133](file://src/core/session.ts#L87-L133)
- [engine.ts:344-476](file://src/core/engine.ts#L344-L476)

### EngineConfig配置结构
- EngineConfig
  - appConfig：AppConfig（含agent、platforms、projects、logLevel）
  - agents：Map<string, Agent>
  - platforms：Map<string, Platform>
- AppConfig
  - agent：AgentConfig（model、permissionMode、systemPrompt、maxTokens、settingSources）
  - platforms：各平台配置（Telegram/Feishu）
  - projects：项目数组（name、platform、workDir）
  - logLevel：日志级别
- 配置加载
  - loadConfig：合并项目配置、Claude Code设置、默认配置
  - 支持JSON/JSONC、环境变量替换、日志级别设置

章节来源
- [engine.ts:14-18](file://src/core/engine.ts#L14-L18)
- [types.ts:128-138](file://src/core/types.ts#L128-L138)
- [config/index.ts:189-242](file://src/config/index.ts#L189-L242)

### 私有方法设计与公共API
- 私有方法
  - getSkillDirs/setWorkDir/getCurrentProject：技能目录与工作目录管理
  - getDirCardData/getStatusCardData/getSessionListCardData/getSkillsCardData：卡片数据提供
  - handleAgentEvent/handleSkill/processChat/handleCommand/executeCommand/executeCardAction：内部处理流程
  - handleDirCommand：目录命令处理
- 公共API
  - handleMessage：对外唯一入口
  - getConfig：获取当前运行态配置
  - getDirCardData/getStatusCardData/getSessionListCardData/getSkillsCardData：平台卡片数据提供

章节来源
- [engine.ts:69-76](file://src/core/engine.ts#L69-L76)
- [engine.ts:89-92](file://src/core/engine.ts#L89-L92)
- [engine.ts:95-171](file://src/core/engine.ts#L95-L171)
- [engine.ts:290-322](file://src/core/engine.ts#L290-L322)
- [engine.ts:324-342](file://src/core/engine.ts#L324-L342)
- [engine.ts:478-739](file://src/core/engine.ts#L478-L739)
- [engine.ts:875-941](file://src/core/engine.ts#L875-L941)
- [engine.ts:867-873](file://src/core/engine.ts#L867-L873)

### 异步消息处理流程与错误处理
- 异步链路
  - 平台回调->Engine.handleMessage->命令/技能/对话分支->Agent.chat->事件流->流式控制器->平台
- 错误处理
  - try/catch包裹handleMessage与processChat
  - Agent事件错误通过onEvent传递，最终反馈平台
  - 日志记录错误上下文（chatId、错误详情）

章节来源
- [engine.ts:174-288](file://src/core/engine.ts#L174-L288)
- [engine.ts:344-476](file://src/core/engine.ts#L344-L476)
- [claude.ts:100-109](file://src/agents/claude.ts#L100-L109)

### 性能监控与资源管理
- 性能指标
  - 启动时间(startTime)、会话数(size)、平台数量、运行时长uptime
  - 对话耗时(duration)、日志级别与文件轮转
- 资源管理
  - 会话持久化（防抖保存）
  - 流式控制器（TelegramStreamingController）：多消息、限长分割、定时flush
  - 目录历史（DirHistory）：项目级分组与最近使用
  - 平台资源：长轮询、表情反应、输入提示

章节来源
- [engine.ts:105-119](file://src/core/engine.ts#L105-L119)
- [telegram.ts:72-95](file://src/platforms/telegram.ts#L72-L95)
- [telegram.ts:110-165](file://src/platforms/telegram.ts#L110-L165)
- [session.ts:58-85](file://src/core/session.ts#L58-L85)
- [logger.ts:36-50](file://src/utils/logger.ts#L36-L50)

## 依赖关系分析

```mermaid
classDiagram
class Engine {
+handleMessage(msg)
+getConfig()
+getDirCardData(chatId)
+getStatusCardData(chatId)
+getSessionListCardData(chatId, page)
+getSkillsCardData(chatId)
}
class SessionManager {
+getOrCreate(platform, chatId, projectId)
+setAgentSessionId(platform, chatId, agentSessionId)
+clear(platform, chatId)
+getAll()
+size
}
class SkillRegistry {
+setDirs(dirs)
+listAll()
+resolve(name)
+invalidate()
}
class ClaudeAgent {
+chat(prompt, sessionId, onEvent)
+listSessions()
+setCwd(cwd)
}
class TelegramPlatform {
+start(handler)
+send(chatId, text, options)
+sendStreaming(chatId, options)
+sendHelpMenu(chatId, groupKey)
+react(chatId, messageId, emoji)
+unreact(chatId, messageId)
+indicateTyping(chatId)
}
class FeishuPlatform {
+start(handler)
+send(chatId, text, options)
+sendHelpCard(chatId, groupKey)
+setCardDataProvider(provider)
}
class Logger {
+setLevel(level)
+setFile(file)
+info(msg, attrs)
+error(msg, attrs)
+warn(msg, attrs)
+debug(msg, attrs)
}
Engine --> SessionManager : "使用"
Engine --> SkillRegistry : "使用"
Engine --> ClaudeAgent : "调用"
Engine --> TelegramPlatform : "路由"
Engine --> FeishuPlatform : "路由"
Engine --> Logger : "记录"
```

图表来源
- [engine.ts:21-66](file://src/core/engine.ts#L21-L66)
- [session.ts:20-30](file://src/core/session.ts#L20-L30)
- [skill.ts:17-26](file://src/core/skill.ts#L17-L26)
- [claude.ts:13-32](file://src/agents/claude.ts#L13-L32)
- [telegram.ts:276-420](file://src/platforms/telegram.ts#L276-L420)
- [feishu.ts:1-100](file://src/platforms/feishu.ts#L1-L100)
- [logger.ts:36-50](file://src/utils/logger.ts#L36-L50)

章节来源
- [engine.ts:21-66](file://src/core/engine.ts#L21-L66)
- [session.ts:20-30](file://src/core/session.ts#L20-L30)
- [skill.ts:17-26](file://src/core/skill.ts#L17-L26)
- [claude.ts:13-32](file://src/agents/claude.ts#L13-L32)
- [telegram.ts:276-420](file://src/platforms/telegram.ts#L276-L420)
- [feishu.ts:1-100](file://src/platforms/feishu.ts#L1-L100)
- [logger.ts:36-50](file://src/utils/logger.ts#L36-L50)

## 性能考量
- 会话持久化采用防抖保存，降低I/O压力。
- 流式输出在Telegram端采用定时flush与多消息拼接，避免频繁编辑导致的API限流。
- 目录历史与技能缓存减少重复IO与解析开销。
- 日志级别与文件轮转避免磁盘膨胀与写放大。
- 并发消息处理：Telegram中间件允许不同topic并发处理，提升吞吐。

## 故障排查指南
- 平台未配置：启动时若无平台可用，记录错误并退出。
- 平台未知或无权限：handleMessage中记录并返回。
- Agent未初始化：processChat中检测并提示。
- 会话冲突：activeChats集合阻止并发对话，提示用户等待或停止。
- 流式发送异常：TelegramStreamingController对编辑失败进行降级（发送新消息）。
- 日志定位：使用initLogger设置日志级别与文件，结合错误事件与上下文属性快速定位问题。

章节来源
- [index.ts:50-53](file://src/index.ts#L50-L53)
- [engine.ts:174-288](file://src/core/engine.ts#L174-L288)
- [engine.ts:344-476](file://src/core/engine.ts#L344-L476)
- [telegram.ts:140-165](file://src/platforms/telegram.ts#L140-L165)
- [logger.ts:168-177](file://src/utils/logger.ts#L168-L177)

## 结论
Engine引擎以清晰的职责划分与完善的错误处理机制，实现了跨平台的消息路由、命令解析、会话管理与Agent集成。通过流式输出与卡片能力，提供了良好的用户体验；通过会话持久化与资源管理策略，保障了系统的稳定性与性能。整体架构具备良好的扩展性，便于新增平台适配器与Agent实现。

## 附录

### 如何扩展Engine功能
- 新增命令
  - 在Command中注册新命令类型并在Engine.executeCommand中实现分支逻辑。
  - 示例路径：[command.ts:8-21](file://src/core/command.ts#L8-L21)，[engine.ts:502-739](file://src/core/engine.ts#L502-L739)
- 自定义消息处理器
  - 在入口处注入自定义MessageHandler，或在平台适配器中扩展中间件。
  - 示例路径：[index.ts:75-78](file://src/index.ts#L75-L78)
- 集成新的平台适配器
  - 实现Platform接口（start、send、sendStreaming、react、indicateTyping等）。
  - 在入口中创建并注册平台实例。
  - 示例路径：[types.ts:62-80](file://src/core/types.ts#L62-L80)，[index.ts:34-48](file://src/index.ts#L34-L48)
- 自定义Agent
  - 实现Agent接口，或基于ClaudeAgent扩展。
  - 在入口中创建Agent并注册到Engine。
  - 示例路径：[types.ts:28-39](file://src/core/types.ts#L28-L39)，[claude.ts:13-32](file://src/agents/claude.ts#L13-L32)
- 自定义技能
  - 在项目或全局目录下创建SKILL.md，Engine会自动扫描并注册。
  - 示例路径：[skill.ts:76-84](file://src/core/skill.ts#L76-L84)，[engine.ts:324-342](file://src/core/engine.ts#L324-L342)