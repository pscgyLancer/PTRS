# PTRS：把 Claude Code / Codex 装进你的 IM

> 一句话：让 Claude Code 和 Codex 这种"终端 AI 编码助手"，能直接通过 Telegram、飞书、个人微信和你聊天、改代码、跑任务。

---

## 一、为什么会有这个工具

我们日常用 Claude Code / Codex 的痛点：

- 必须坐在电脑前，开着终端
- 跑长任务时（重构、批量修改、CI 调试）只能盯着窗口
- 出门、开会、坐地铁的时候，想让它"再跑一轮"完全没办法
- 团队没法共享一台 AI 编码机器：每个人都要自己装 CLI、配 API key、配权限
- AI 输出/思考过程在终端里转瞬即逝，没法回看历史

**PTRS 把这些 CLI Agent 包装成一个可以从 IM 操控的服务**：你在 Telegram/飞书/微信发一句话，PTRS 把它转给 Claude Code 或 Codex 跑，再把流式输出（思考、工具调用、最终回答）以 IM 原生的"流式卡片"形式实时回给你。

---

## 二、典型使用场景

### 场景 1：通勤路上让 AI 帮我修 bug

早上挤地铁看到线上告警。打开 Telegram 私聊机器人：

> 你在 ~/work/api-server 这个仓库，先看看 logs/error-2026-05-04.log 找一下 panic stack，然后定位代码改一下，跑一下 `go test ./...` 验证。

PTRS 把这条消息送进 Claude Code，机器人开始流式回复：

- 折叠面板里显示"思考中…2.3s"
- 中间显示工具调用进度（🟢 Read · 🟢 Grep · 🔵 Edit）
- 最后给出修改总结 + token/成本

到公司前任务已经跑完，去仓库 `git diff` 一眼就能 review。

### 场景 2：飞书群里和同事一起调一个长 PR

把机器人拉进项目群，所有人都能 @它：

- 产品："帮我把这段需求转成接口契约"
- 后端："基于这个契约生成 handler 骨架"
- QA："给这些 handler 写一组 happy path 测试"

机器人在群里以**飞书富卡片**形式实时呈现思考过程和工具调用，每个人都能围观、回看、追问，等同于"有个 AI 同事一直在群里"。

### 场景 3：让 AI 主动汇报 / 定时跑任务

PTRS 自带 `/loop` 命令：

```
/loop 5m /git-pull-and-build
```

每 5 分钟拉一次主分支、跑构建、把结果以消息形式 push 给你。可以拿来做：

- 部署后冒烟检查
- 第三方 API 健康轮询
- 数据每日汇总

### 场景 4：在微信上直接喊 AI 干活

扫码绑定个人微信（ilink bot 协议）后，可以从手机微信发：

> "把今天 inbox 里的截图整理成一份 Markdown 周报，存到桌面"

机器人完成后通过 `ptrs send --file` 把结果文档**主动推回**到当前微信对话。

### 场景 5：随时切换模型 / 切换 Agent / 切目录

通过 IM 命令直接改运行时状态：

- `/agent claude` ↔ `/agent codex`：在两种 Agent 之间切换
- `/model claude-opus-4-6`：切到更强的模型
- `/dir ~/projects/foo`：切换工作目录
- `/mode acceptEdits`：调整权限模式（敢不敢自动改文件、跑 Bash）
- `/reload`：改完 `~/.ptrs/config.jsonc` 后热加载，无需重启

---

## 三、核心能力

| 能力 | 说明 |
|---|---|
| **多 Agent** | Claude Agent（基于 `@anthropic-ai/claude-agent-sdk`）+ Codex Agent（基于 `@openai/codex-sdk`），共存可切 |
| **多 IM 平台** | Telegram、飞书、个人微信（ilink），统一抽象，配置即开关 |
| **流式 UI** | 飞书 `collapsible_panel` / TG `<blockquote expandable>`，实时显示思考过程、工具调用、状态、耗时、模型、成本 |
| **思考过程渲染** | 折叠面板 + 计时；针对 Claude 4 加密思考有 `hide / placeholder / badge` 三态降级，每平台可独立配置 |
| **会话管理** | `/sessions /switch /clear /new`，按 chat 隔离；支持持久化历史 |
| **权限模式** | `default / acceptEdits / bypassPermissions / plan` 四档，IM 上点按钮就能"批准/拒绝/全部允许" |
| **MCP 集成** | 配置文件里写 `mcpServers`，IM 里 `/mcp on/off <name>` 实时启停 |
| **Skills** | 兼容 Claude Code 的 `.claude/skills/`，在 IM 命令菜单里自动出现 |
| **CLI 反向通道** | 服务运行后 AI 可以通过 `ptrs send --image / --file / --chat-id` 主动把媒体推回任意对话 |
| **热加载 / 热重启** | `/reload` 改配置不停服，`/restart` 拉最新代码重启 |
| **附件上下行** | 用户发图片/文件 → 自动作为附件喂给 Agent；Agent 回图片/文件 → 通过 ptrs CLI 推回 |

---

## 四、几个让人眼前一亮的工程细节

1. **所有平台共用同一个消息引擎**（`src/core/engine.ts`）。一段 Agent 输出，会被同时渲染成 Telegram HTML 和飞书 JSON 卡片，UI 配置（streaming / footer / thinking / toolSummary）也是统一的，可全局也可按平台覆盖。
2. **思考过程做了完整的状态机**：流式增量、计时冻结、加密签名兜底、字符预算控制、多轮 thinking 拼接，参考了 lobehub 的"无明文不渲染"哲学。
3. **CLI 内嵌 API Server**：`ptrs send` 本质是发 HTTP 给本机 API Server，端口写在 `~/.ptrs/api.port`。这让 AI 子进程能反向通信回主服务，向用户推送结果。
4. **配置极简**：`~/.ptrs/config.jsonc`（JSONC 支持注释）一份配置定全部，配合 `~/.claude/settings.json` 自动复用 Claude Code 的权限/MCP/env。
5. **个人微信用 ilink bot 协议**：内置 `ptrs weixin setup` 子命令，扫码登录直接出 token，无需自己折腾协议。

---

## 五、最小上手步骤

```bash
# 1. 克隆 + 编译
git clone https://github.com/pscgyLancer/PTRS.git
cd PTRS
npm install
npm run build
npm link        # 让 ptrs 命令全局可用

# 2. 拷贝示例配置
cp config.example.jsonc ~/.ptrs/config.jsonc
# 编辑：填 TELEGRAM_BOT_TOKEN 或 FEISHU_APP_ID/SECRET

# 3. 启动
ptrs
# 或：ptrs start
```

启动成功后，去你的 IM 给机器人发 `/help` 即可看到所有命令。

> ⚠️ **安全注意**：`config.jsonc`、`.env` 和 `.ptrs/`（运行时数据与附件）已加入 `.gitignore`，不要把机器人 Token、App Secret 等凭证提交到仓库。PTRS 能让 Agent 操作本机文件和执行命令，只把机器人开放给可信的人，并按需收紧权限模式。

---

## 六、适合谁 / 不适合谁

**适合**：

- 重度使用 Claude Code / Codex，想把它"服务化"的人
- 团队有共享 AI 编码工作站需求（一台机器，多人通过 IM 接入）
- 想做长任务、定时任务、随手任务，但又不想为此搭后端的人
- 喜欢在手机/会议中也能让 AI 干活的人

**不适合**：

- 只想短平快用一次 AI 写代码 → 直接 Claude Code 就够了
- 强合规环境，禁止 AI 操作本地文件 → 需要先评估权限模型

---

## 七、一句话总结给老板

> **PTRS = AI 编码助手的 IM 远程控制器。把"必须坐在电脑前敲终端"的 AI，变成"随时随地一句话调动"的 AI 同事。**

---

Author: [pscgyLancer](https://github.com/pscgyLancer) · License: MIT
