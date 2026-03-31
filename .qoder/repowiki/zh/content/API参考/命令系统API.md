# 命令系统API

<cite>
**本文档引用的文件**
- [src/core/command.ts](file://src/core/command.ts)
- [src/core/types.ts](file://src/core/types.ts)
- [src/core/engine.ts](file://src/core/engine.ts)
- [src/core/session.ts](file://src/core/session.ts)
- [src/core/skill.ts](file://src/core/skill.ts)
- [src/platforms/telegram.ts](file://src/platforms/telegram.ts)
- [src/config/index.ts](file://src/config/index.ts)
- [src/index.ts](file://src/index.ts)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构概览](#架构概览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考虑](#性能考虑)
8. [故障排除指南](#故障排除指南)
9. [结论](#结论)

## 简介

AI IM Bridge 是一个基于 TypeScript 的即时通讯桥接系统，支持 Telegram 和飞书平台。该系统提供了完整的命令系统API，允许用户通过命令与 AI Agent 进行交互。

本项目的核心功能包括：
- 命令解析和执行机制
- 会话管理
- 目录切换和工作空间管理
- 权限模式控制
- 模型配置管理
- 技能系统集成
- 多平台支持

## 项目结构

项目采用模块化架构设计，主要分为以下几个核心模块：

```mermaid
graph TB
subgraph "核心模块"
Command[命令系统]
Engine[消息引擎]
Session[会话管理]
Skill[技能系统]
end
subgraph "平台模块"
Telegram[Telegram平台]
Feishu[飞书平台]
end
subgraph "配置模块"
Config[配置管理]
Types[类型定义]
end
subgraph "工具模块"
Logger[日志系统]
Utils[工具函数]
end
Command --> Engine
Engine --> Session
Engine --> Skill
Engine --> Telegram
Engine --> Feishu
Config --> Engine
Types --> Command
Types --> Engine
Types --> Session
Types --> Skill
```

**图表来源**
- [src/core/command.ts:1-72](file://src/core/command.ts#L1-L72)
- [src/core/engine.ts:1-943](file://src/core/engine.ts#L1-L943)
- [src/core/session.ts:1-152](file://src/core/session.ts#L1-L152)
- [src/core/skill.ts:1-181](file://src/core/skill.ts#L1-L181)
- [src/platforms/telegram.ts:1-610](file://src/platforms/telegram.ts#L1-L610)

**章节来源**
- [src/index.ts:1-102](file://src/index.ts#L1-L102)
- [src/core/types.ts:1-227](file://src/core/types.ts#L1-L227)

## 核心组件

### 命令类型定义

命令系统基于 TypeScript 的枚举类型定义，确保类型安全和完整的命令支持。

```mermaid
classDiagram
class CommandType {
<<enumeration>>
+clear
+mode
+model
+help
+status
+new
+sessions
+stop
+dir
+skills
+switch
}
class ParsedCommand {
+boolean isCommand
+CommandType type
+string args
}
class CommandParser {
+parseCommand(content : string) ParsedCommand
+getHelpText() string
}
CommandParser --> CommandType : uses
CommandParser --> ParsedCommand : creates
```

**图表来源**
- [src/core/types.ts:207-226](file://src/core/types.ts#L207-L226)
- [src/core/command.ts:24-45](file://src/core/command.ts#L24-L45)

### 命令解析机制

命令解析器负责将用户输入转换为结构化的命令对象，支持多种命令格式和参数解析。

**章节来源**
- [src/core/command.ts:1-72](file://src/core/command.ts#L1-L72)
- [src/core/types.ts:207-226](file://src/core/types.ts#L207-L226)

## 架构概览

系统采用分层架构设计，从底层的平台抽象到上层的消息处理引擎：

```mermaid
sequenceDiagram
participant User as 用户
participant Platform as 平台层
participant Engine as 引擎层
participant Agent as Agent层
participant Session as 会话管理
User->>Platform : 发送消息
Platform->>Engine : handleMessage(msg)
Engine->>Engine : parseCommand(msg.content)
alt 命令消息
Engine->>Engine : handleCommand(type, args)
Engine->>Session : 执行相应操作
Engine->>Platform : 发送响应
else 普通对话
Engine->>Agent : processChat(msg)
Agent-->>Engine : AgentEvent流
Engine->>Platform : 实时更新响应
end
Platform-->>User : 最终响应
```

**图表来源**
- [src/core/engine.ts:174-288](file://src/core/engine.ts#L174-L288)
- [src/core/command.ts:24-45](file://src/core/command.ts#L24-L45)

## 详细组件分析

### 命令解析器

命令解析器是整个命令系统的核心组件，负责将原始消息内容转换为可执行的命令结构。

#### 命令前缀和格式

- **命令前缀**: `/` 字符
- **命令格式**: `/command [arguments]`
- **参数分隔**: 空白字符分隔
- **大小写**: 自动转换为小写

#### 支持的命令列表

系统支持以下内置命令：

| 命令 | 参数 | 功能描述 |
|------|------|----------|
| clear | 无 | 清除当前会话 |
| mode | [mode] | 设置权限模式 |
| model | [model] | 设置AI模型 |
| help | [group] | 显示帮助信息 |
| status | 无 | 查看当前状态 |
| new | [prompt] | 创建新会话 |
| sessions | [page] | 列出历史会话 |
| stop | 无 | 停止当前对话 |
| dir | [arg] | 切换工作目录 |
| skills | 无 | 列出可用技能 |
| switch | <n> | 切换到第n个会话 |

**章节来源**
- [src/core/command.ts:8-21](file://src/core/command.ts#L8-L21)
- [src/core/command.ts:24-45](file://src/core/command.ts#L24-L45)

### 命令执行流程

命令执行采用统一的处理流程，确保一致性和可靠性：

```mermaid
flowchart TD
Start([命令接收]) --> Parse["解析命令<br/>parseCommand()"]
Parse --> Valid{"是否为有效命令？"}
Valid --> |否| NormalChat["进入普通对话流程"]
Valid --> |是| CommandSwitch["根据命令类型分发"]
CommandSwitch --> Clear["clear: 清除会话"]
CommandSwitch --> Mode["mode: 设置权限模式"]
CommandSwitch --> Model["model: 设置模型"]
CommandSwitch --> Help["help: 显示帮助"]
CommandSwitch --> Status["status: 查看状态"]
CommandSwitch --> New["new: 创建新会话"]
CommandSwitch --> Sessions["sessions: 列出会话"]
CommandSwitch --> Stop["stop: 停止对话"]
CommandSwitch --> Dir["dir: 切换目录"]
CommandSwitch --> Skills["skills: 列出技能"]
CommandSwitch --> Switch["switch: 切换会话"]
Clear --> Response["发送响应"]
Mode --> Response
Model --> Response
Help --> Response
Status --> Response
New --> Response
Sessions --> Response
Stop --> Response
Dir --> Response
Skills --> Response
Switch --> Response
NormalChat --> Response
Response --> End([流程结束])
```

**图表来源**
- [src/core/engine.ts:478-739](file://src/core/engine.ts#L478-L739)
- [src/core/engine.ts:512-738](file://src/core/engine.ts#L512-L738)

### 权限模式系统

系统支持四种不同的权限模式，用于控制AI Agent的操作权限：

| 模式 | 标识符 | 描述 | 特殊行为 |
|------|--------|------|----------|
| 默认模式 | `default` | 需要确认敏感操作 | 所有敏感操作需要确认 |
| 接受编辑 | `acceptEdits` | 自动接受文件编辑 | 自动确认文件编辑操作 |
| 绕过权限 | `bypassPermissions` | 自动执行所有操作 | 无需确认任何操作 |
| 计划模式 | `plan` | 先制定计划再执行 | 先生成操作计划 |

**章节来源**
- [src/core/types.ts:16-17](file://src/core/types.ts#L16-L17)
- [src/core/engine.ts:638-674](file://src/core/engine.ts#L638-L674)

### 目录管理系统

工作目录管理系统支持多项目的工作空间管理和历史记录跟踪：

```mermaid
classDiagram
class DirHistory {
+add(project : string, dir : string) void
+get(project : string, index : number) string
+list(project : string) string[]
+getCurrent(project : string) string
}
class Engine {
-dirHistory : DirHistory
-currentWorkDir : string
-baseWorkDir : string
+setWorkDir(dir : string) void
+handleDirCommand(platform, chatId, args) void
}
Engine --> DirHistory : uses
DirHistory --> Engine : 被调用
```

**图表来源**
- [src/core/engine.ts:78-87](file://src/core/engine.ts#L78-L87)
- [src/core/engine.ts:875-941](file://src/core/engine.ts#L875-L941)

### 会话管理器

会话管理器负责维护用户会话状态，支持持久化存储和实时状态管理：

```mermaid
stateDiagram-v2
[*] --> 未初始化
未初始化 --> 已创建 : getOrCreate()
已创建 --> 会话中 : 开始对话
会话中 --> 已结束 : 对话完成
已结束 --> 已清理 : clear()
已清理 --> 已创建 : 新对话
会话中 --> 已清理 : clear()
state 已创建 {
[*] --> 等待对话
等待对话 --> 会话中 : 开始对话
}
state 会话中 {
[*] --> 进行中
进行中 --> 已结束 : 对话完成
}
```

**图表来源**
- [src/core/session.ts:87-133](file://src/core/session.ts#L87-L133)

**章节来源**
- [src/core/session.ts:1-152](file://src/core/session.ts#L1-L152)

### 技能系统

技能系统允许用户扩展AI Agent的功能，通过自定义技能文件实现特定任务自动化：

```mermaid
classDiagram
class Skill {
+string name
+string displayName
+string description
+string prompt
+string source
}
class SkillRegistry {
+dirs : string[]
+cache : Skill[]
+setDirs(dirs : string[]) void
+listAll() Skill[]
+resolve(name : string) Skill
+invalidate() void
}
class Engine {
-skills : SkillRegistry
+getSkillsCardData() SkillsCardData
+getSkillsText() string
}
Engine --> SkillRegistry : uses
SkillRegistry --> Skill : manages
```

**图表来源**
- [src/core/skill.ts:7-14](file://src/core/skill.ts#L7-L14)
- [src/core/skill.ts:16-85](file://src/core/skill.ts#L16-L85)

**章节来源**
- [src/core/skill.ts:1-181](file://src/core/skill.ts#L1-L181)

## 依赖关系分析

系统采用松耦合的设计，各组件之间通过清晰的接口进行通信：

```mermaid
graph LR
subgraph "外部依赖"
SDK[Anthropic SDK]
GrammY[Telegram SDK]
Lark[飞书 SDK]
end
subgraph "内部模块"
Command[命令系统]
Engine[消息引擎]
Session[会话管理]
Skill[技能系统]
Platform[平台接口]
end
Command --> Types[类型定义]
Engine --> Command
Engine --> Session
Engine --> Skill
Engine --> Platform
Platform --> GrammY
Platform --> Lark
Engine --> SDK
Types -.-> Engine
Types -.-> Command
Types -.-> Session
Types -.-> Skill
```

**图表来源**
- [src/core/engine.ts:1-12](file://src/core/engine.ts#L1-L12)
- [src/platforms/telegram.ts:1-7](file://src/platforms/telegram.ts#L1-L7)

**章节来源**
- [src/index.ts:1-102](file://src/index.ts#L1-L102)
- [package.json:15-26](file://package.json#L15-L26)

## 性能考虑

### 流式响应优化

系统实现了智能的流式响应机制，通过 Telegram 的流式控制器提供更好的用户体验：

- **更新间隔**: 150ms 的更新周期，平衡流畅度和性能
- **消息分割**: 自动处理超长消息的分割和重组
- **内存管理**: 及时清理定时器和资源
- **错误恢复**: 自动处理消息编辑失败的情况

### 并发处理

系统支持多线程和并发消息处理：

- **独立处理**: 不同聊天线程的并发处理
- **会话隔离**: 每个聊天会话的独立状态管理
- **资源池**: 复用连接和资源，减少开销

### 缓存策略

- **技能缓存**: 技能列表的内存缓存，避免重复扫描
- **会话持久化**: 会话状态的定期保存，防止数据丢失
- **配置缓存**: 配置文件的缓存机制

## 故障排除指南

### 常见问题及解决方案

#### 命令解析失败

**症状**: 用户输入命令但无响应
**原因**: 
- 缺少命令前缀 `/`
- 命令名拼写错误
- 参数格式不正确

**解决方案**:
1. 确认命令以 `/` 开头
2. 检查命令拼写是否正确
3. 参考 `/help` 命令获取正确的参数格式

#### 会话相关问题

**症状**: `/sessions` 命令无响应或报错
**原因**:
- Agent 不支持会话列表功能
- 网络连接问题
- 权限不足

**解决方案**:
1. 检查 Agent 配置
2. 验证网络连接
3. 确认用户权限

#### 目录切换失败

**症状**: `/dir` 命令执行失败
**原因**:
- 目录不存在
- 权限不足
- 路径格式错误

**解决方案**:
1. 使用 `/dir` 无参数查看可用目录
2. 确认目录存在且可访问
3. 检查路径格式

#### 技能调用失败

**症状**: 自定义技能无法执行
**原因**:
- SKILL.md 文件格式错误
- 技能文件缺失
- 参数传递错误

**解决方案**:
1. 检查 SKILL.md 文件格式
2. 确认技能文件位于正确位置
3. 验证参数格式

**章节来源**
- [src/core/engine.ts:281-287](file://src/core/engine.ts#L281-L287)
- [src/core/engine.ts:455-471](file://src/core/engine.ts#L455-L471)

## 结论

AI IM Bridge 的命令系统API提供了完整、灵活且易于扩展的命令处理框架。通过清晰的类型定义、模块化的架构设计和完善的错误处理机制，系统能够满足各种复杂的命令处理需求。

### 主要特性总结

1. **类型安全**: 基于 TypeScript 的强类型系统
2. **扩展性强**: 支持自定义命令和技能
3. **平台无关**: 统一的命令接口适配多平台
4. **性能优化**: 流式响应和并发处理
5. **易用性**: 直观的命令语法和帮助系统

### 未来发展建议

1. **命令插件系统**: 支持动态加载自定义命令
2. **命令权限控制**: 更细粒度的命令访问控制
3. **命令历史**: 支持命令历史记录和重放
4. **命令模板**: 支持命令模板和参数验证
5. **国际化支持**: 多语言命令和帮助文本

该系统为构建复杂的消息处理应用提供了坚实的基础，开发者可以在此基础上快速扩展功能并满足特定业务需求。