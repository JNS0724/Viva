<div align="center">
<img src="docs/images/icon.png" width="96" alt="Viva 的女仆图标">

# Viva

**会主动跟进、也会替你分担的桌面 AI 助手。**<br>
主对话理解上下文并调度后台任务；随口提的事到点做好，直接发回主对话；动手之前先问你。

[English](README.md) · [简体中文](README.zh-CN.md)

[![最新版本](https://img.shields.io/github/v/release/JNS0724/Viva?include_prereleases&label=%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC)](https://github.com/JNS0724/Viva/releases)
[![检查](https://github.com/JNS0724/Viva/actions/workflows/check.yml/badge.svg)](https://github.com/JNS0724/Viva/actions/workflows/check.yml)
[![平台](https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-macOS%20%7C%20Windows-5AA9FF)](#下载安装)
[![许可证](https://img.shields.io/github/license/JNS0724/Viva?label=%E8%AE%B8%E5%8F%AF%E8%AF%81)](LICENSE)

[下载](https://github.com/JNS0724/Viva/releases) · [功能说明](docs/features.zh-CN.md) · [系统设计](docs/system-design.zh-CN.md) · [开发](docs/development.zh-CN.md)

<img src="docs/images/demo.gif" width="880" alt="定时任务的全过程：说「周五下班前要交周报」，出现「要我定时做吗」卡片，点定时保存，在「定时任务」页查看安排">

<sub>真实应用的录屏：说一句 → 它提议定时 → 你点头保存 → 到点无人值守运行并直接把结果发回主对话。</sub>
</div>

> Viva 是基于开源 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）构建的个人项目，不是 DeepSeek 官方产品。可同时接入 DeepSeek API 与自定义提供方（兼容 OpenAI 或 Anthropic 接口）。
>
> 界面截屏以中文界面录制。「设置 → 语言」（跟随系统 / 简体中文 / English）与「设置 → 外观」（跟随系统 / 深色（深海蓝） / 浅色（晴海瓷白））均可实时切换，不重启会话、不影响对话语言。

## 为什么是 Viva

大多数 AI 助手既要等你每次开口，又会在干活时占住整个对话窗口。Viva 专注解决日常工作里最费心的两件事——说过就忘的后续跟进，以及一做起来就打断思路的多步杂活：

- **主动跟进**：从对话里听出以后要做的事，先发卡片征求你同意；到点无人值守跑完，把结果直接送回主对话。
- **主对话不卡手**：主会话专注理解上下文、检索背景与分派请求，把调研、跑命令、网页操作和改文件交给独立后台会话（并发改代码仓时自动分配隔离 Git worktree）；工作中随时插话不打断节奏。
- **始终在你的边界内**：定时只保存你点过头的事，无人值守运行时凡需交互确认的操作一律拒绝；有风险的修改与命令先弹确认卡片问你。

## 亮点

### 主动定时与无人值守跟进

说一句「周五下班前要交周报，到时候帮我按上周的格式起草」，Viva 会把任务写成自包含提示词，在当前轮次下生成提议卡片。点「修改」可直接调整名称、说明或周期（只一次、每天、每周几、每月几号或自定义 cron），点「定时」才会保存；后续改期、暂停或删除，在对话里说一句或在「定时任务」页操作即可。

<table>
<tr>
<td width="50%"><img src="docs/images/schedule-card.png" alt="「要我定时做吗」卡片：周报，每周五 16:00，支持定时、修改或不用"></td>
<td width="50%"><img src="docs/images/schedules-page.png" alt="定时任务子页面：查看已安排的周报定时，支持暂停、恢复或删除"></td>
</tr>
<tr>
<td align="center"><sub>提议定时：卡片上可直接修改时间与内容，点头才保存</sub></td>
<td align="center"><sub>定时任务页：集中查看、暂停、恢复或删除已安排的定时</sub></td>
</tr>
</table>

到点时，定时任务在原工作目录的独立无人值守会话里按所选权限运行——凡需人工确认的操作直接拒绝而不干等——跑完后把结果直投主对话并弹出桌面通知。休眠或关机错过的最近一次会在唤醒或重开时补跑（失败最多重试 3 次）；在设置中开启「开机启动」即可让 Viva 静默驻留托盘按时值守。

### 主对话调度、确认与过程透明

主会话通过 `viva-routing` 路由每条提问与工作中插话：直接问答、应用内操作与轻量只读查看留在主对话，多步调研、跑命令、浏览器操作和改文件交给独立的**后台**会话（最多 5 个并发执行，支持按目标复用会话、并发改仓独立 Git worktree、附图透传与小文本文件内联），完成后汇总回传主对话。

待审批操作与后台提问直接在**主对话底部**以卡片呈现，删文件或跑高风险命令前展示完整参数。输入框左下可随时切换模型、工作目录（默认「Viva 的文件」沙箱或任意项目目录）与四档权限（**仅可查看** / **工作区修改** / **自动**（实验） / **完全**）。点击每轮回执上的「查看过程」，即可在右侧抽屉只读查看思考、工具调用、完整模型提示词与原始 JSON。

<table>
<tr>
<td width="50%"><img src="docs/images/approval.png" alt="主对话底部的确认卡片：运行命令删除 drafts 里的临时文件，支持允许或拒绝"></td>
<td width="50%"><img src="docs/images/agent-activity-detail.png" alt="右侧过程抽屉的模型调用只读详情：查看实际提示词、消息角色与原始 JSON"></td>
</tr>
<tr>
<td align="center"><sub>先问再动手：主对话与后台任务的敏感操作直接在对话底部确认</sub></td>
<td align="center"><sub>查看过程：每一步思考、工具调用、完整提示词与原始 JSON 只读可查</sub></td>
</tr>
</table>

### 对话、文件、桌面岛与双主题

主界面支持流式 Markdown、表格与任务清单、上下文用量、轮次刻度，以及右侧只读工作区文件预览（Markdown、代码高亮、CSV/TSV、图片）。内置开源可变字体离线清晰显示，在「设置 → 外观」可实时切换**深色（深海蓝）**与**浅色（晴海瓷白）**双主题，或跟随系统。

<table>
<tr>
<td width="50%"><img src="docs/images/chat.png" alt="深色（深海蓝）主题对话：本周进展按 Markdown 排版，含任务清单和表格"></td>
<td width="50%"><img src="docs/images/files.png" alt="深色（深海蓝）主题文件抽屉：右侧工作区目录与本周进展.md 实时预览"></td>
</tr>
<tr>
<td align="center"><sub>深色（深海蓝）：流式 Markdown、表格、上下文用量与轮次刻度</sub></td>
<td align="center"><sub>深色（深海蓝）：只读工作区树与 Markdown、代码、CSV、图片预览</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/images/chat-light.png" alt="浅色（晴海瓷白）主题对话：本周进展按 Markdown 排版，含任务清单和表格"></td>
<td width="50%"><img src="docs/images/files-light.png" alt="浅色（晴海瓷白）主题文件抽屉：右侧工作区目录、后台任务状态与本周进展.md 实时预览"></td>
</tr>
<tr>
<td align="center"><sub>浅色（晴海瓷白）：清透海雾与瓷白层次搭配钴蓝强调色</sub></td>
<td align="center"><sub>浅色（晴海瓷白）：工作区目录、后台完成态与实时预览</sub></td>
</tr>
</table>

关掉窗口后 Viva 留在托盘，屏幕上方保留可开关的 **Viva 桌面岛**：通过状态环与角标一眼看出进度或待处理事项，审批和单选提问可直接在岛上完成。在任何应用里按 `⌘⇧Space`（Windows 为 `Ctrl+Shift+Space`）都能唤出快捷输入，也可直接拖入文件与图片。

<img src="docs/images/desk-island.png" alt="桌面上的 Viva 岛：左边直接处理任务的命令确认，右边是按全局快捷键打开的输入框">

### 更多能力

- **长期记忆（关于你）**：记忆在受监管的独立 worker 旁路运行，重启或异常不影响主对话、后台任务和定时。以受管本地 Markdown（`daily/` 每日笔记与 `personal` / `procedure` / `wiki` 整理摘要）为单一事实源，保留原文依据与可撤销编辑；`viva-memory` 也支持独立用于 DSH 和 DSH Web。
- **能力中心（技能 · MCP · 插件）与浏览器工具**：对话里说一句即可接入 stdio / Streamable HTTP MCP 服务或存为 skill，密钥在专用加密卡片中填写、不经过模型；支持校验并从 Claude Desktop、Claude Code、Codex、Cursor 或本机 dsh 导入技能与 MCP，并内置 `pnpm` 管理 dsh 插件（支持公司私有源）。后台任务内置沙箱 Chrome 网页操作与经审批保存的站点级登录态（`viva-browser`）。
- **多模型接入与自适应模型池**：并列支持自定义 OpenAI（Chat Completions / Responses）、Anthropic Messages 提供方与 DeepSeek API，自动识别读图能力（`读图` 标记），支持模型优先级排序、自定义提供方请求体上限与会话模型徽标。配置多模型后，后台任务、子代理与记忆整理优先分配高优先级空闲路由，遇 429 / 配额错误自动退避，处理图片时自动切换视觉模型。
- **不确定就先问**：缺少影响结果的关键信息且记忆里查不到时，弹出结构化选项卡片确认，不盲猜。
- **回顾与本地诊断**：`⌘F` / `Ctrl+F` 全文搜索、助手历史检索与原文跳转、按话题 / 任务 / 文件 / 收藏筛选、Markdown 导出，以及本机脱敏 JSONL 诊断日志与 ZIP 归档导出。

## 架构概览

```mermaid
flowchart LR
  U["提问 / 工作中插话"] --> R{"主会话路由<br>viva-routing"}
  R -->|直接回答 / 应用操作| M["主对话 · 定时与能力卡片"]
  R -->|调研 / 命令 / 网页 / 改文件| B["后台任务会话 · Worktree 与模型池"]
  B -->|内联审批 · 完成后回传| M
  M -->|你点「定时」| S["定时任务页"]
  S -->|到点无人值守运行| M
```

- **四层进程边界**：沙箱渲染进程（`src/renderer`，原生 TypeScript + DOM、离线字体、严格 CSP）→ 契约校验 IPC → Electron 外壳（`src/shell`，窗口、托盘、桌面岛、快捷键、系统钥匙串）→ 本机回环 HTTP + SSE → 不依赖 Electron 的 Node 后端（`src/backend`，事务化 `app.db`、任务运行时、定时调度）→ 经单一双向鉴权 `node:net` JSON-RPC 通道（`viva-host`）驱动内嵌 **dsh**，并监管独立的**记忆 worker**。
- **插件化契约**：14 个内置 `viva-*` 插件（`host`、`routing`、`worktree`、`browser`、`memory`、`tasks`、`trace`、`steer`、`history`、`permission`、`questions`、`config`、`mcp`、`plugins`）通过版本化契约扩展 dsh，不改动 dsh 源码；定时周期复用 `@deepseek-ai/dsh-schedule`。
- 详细设计：[系统架构设计](docs/system-design.zh-CN.md) · [主 Agent 路由设计](docs/agent-routing-design.zh-CN.md) · [记忆运行时解耦](docs/memory-runtime-decoupling.zh-CN.md) · [功能说明](docs/features.zh-CN.md)。

## 下载安装

从 [Releases](https://github.com/JNS0724/Viva/releases) 下载：

| 平台 | 文件 |
|---|---|
| macOS（Apple 芯片） | `Viva-x.y.z-mac-arm64.dmg` |
| Windows（x64） | `Viva-x.y.z-win-x64-setup.exe` |

安装包暂未代码签名，首次打开需多一步：

- **macOS**：把 Viva 拖进「应用程序」，右键点 Viva →「打开」→「打开」。如提示「已损坏」，在终端运行 `xattr -dr com.apple.quarantine /Applications/Viva.app`。
- **Windows**：出现「Windows 已保护你的电脑」时，点「更多信息」→「仍要运行」。

## 快速开始

1. 点击首页「连接模型」，在「设置 → 模型接入」添加自定义 OpenAI / Anthropic 兼容提供方，或填入 [DeepSeek API key](https://platform.deepseek.com/api_keys)。
2. 直接说出要做的事（例如整理周报摘要或清理临时文件）。多步读写会自动交由后台执行，敏感操作先在对话底部确认卡片中核对再点「允许」。
3. 说一件以后要做的事并在卡片上点「定时」，到点后结果会直接回到主对话。
4. 在「设置」按喜好选择界面**语言**与**外观**（深色 / 浅色 / 跟随系统）。

## 隐私与安全

- **密钥本机加密**：模型 key、MCP 凭据、私有源令牌与保存的浏览器登录态均由系统钥匙串保护的数据密钥（macOS Keychain / Windows DPAPI + AES-256-GCM）加密存储在本机；界面只显示密钥末 4 位，绝不进入模型提示词或事件日志。
- **遵守 dsh 权限档位**：助手不经询问即可执行的操作完全由所选 dsh 档位（**仅可查看**、**工作区修改**、**自动**、**完全**）与沙箱决定；定时任务无人值守运行时，凡需交互确认的操作一律拒绝。
- **数据留在本机**：对话、记忆文件与索引、后台任务、定时、字体与脱敏诊断日志均保留在本机，Viva 没有自建服务器。仅在调用模型、联网与浏览器工具（内网网关下默认关闭 DeepSeek 联网搜索）或你主动接入的服务时联网。本地对话以明文存于 SQLite（开启 `secure_delete`）。

## 从源码运行

开发与打包需要 Node.js 24：

```bash
npm install
npm start                # 编译并启动应用
npm run typecheck        # 全仓 TypeScript 类型检查
npm test                 # 运行完整单元与集成测试
npm run test:fast        # 快速反馈测试子集
npm run smoke            # 启动真实 Electron 跑桌面端到端冒烟
npm run showcase         # 重新生成 README 截图与 demo.gif（需 ffmpeg）
npm run check:i18n       # 校验中英文文档配对、本地链接与哈希
```

打包、分层测试与内嵌 dsh 细节见 [开发、打包与测试](docs/development.zh-CN.md)。

## 文档

- [功能说明](docs/features.zh-CN.md)：Viva 岛、工作中插话、后台任务、定时任务、能力中心、多模型池、记忆与回顾
- [开发、打包与测试](docs/development.zh-CN.md)（含 [国际化维护](docs/development.zh-CN.md#国际化)）
- [系统架构设计](docs/system-design.zh-CN.md)：外壳与后端拆分、回环协议、`viva-host` 单通道、存储与恢复
- [主 Agent 路由设计](docs/agent-routing-design.zh-CN.md)：主会话请求路由、输出门控与轮次隔离
- [记忆运行时解耦](docs/memory-runtime-decoupling.zh-CN.md) 与 [记忆 Owner 隔离](docs/memory-owner-isolation.zh-CN.md)
- [本地日志与诊断设计](docs/logging-design.zh-CN.md)
- [界面规范](docs/ui-guidelines.zh-CN.md)：深海蓝 / 晴海瓷白双主题、组件与角色状态规范
- [发版前的真模型验证](docs/live-check.zh-CN.md)

## 参与

欢迎在 [Issues](https://github.com/JNS0724/Viva/issues) 反馈问题或建议。提交 PR 前请在本机运行 `npm run typecheck` 与 `npm test`（改动文档需运行 `npm run check:i18n`，涉及生命周期、IPC、存储或打包的重大变更需先运行 `npm run build` 和 `npm run smoke`）。每个 PR 会在 macOS 与 Windows 上运行类型检查、核心对话验证并构建安装包；完整源码、冒烟与安装后验收由每日构建和发布工作流执行。

## 许可证

Viva 以 [MIT 许可证](LICENSE) 发布。内置第三方软件遵循各自许可证（主要为 MIT、Apache-2.0、BSD 或 ISC；DeepSeek Harness 为 MIT）。完整清单、许可原文与源码位置见应用内及每个 Release 附带的 `THIRD_PARTY_NOTICES.txt`：

- **Electron 与 Chromium**：许可文件随应用分发（`LICENSE.electron.txt`、`LICENSES.chromium.html`）。
- **libvips（LGPL-3.0）**：独立可替换动态库，声明中标明版本与源码地址。

你也可以在 [Issues](https://github.com/JNS0724/Viva/issues) 中索取对应源码。
