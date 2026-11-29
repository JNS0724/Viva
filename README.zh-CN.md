[English](README.md) | 简体中文

<div align="center">

<img src="docs/images/icon.png" width="96" alt="Viva 的女仆图标">

# Viva

**会主动跟进、也会替你分担的桌面 AI 助手。**<br>
主对话理解上下文并调度后台任务；随口提的事到点做好，直接发回主对话；动手之前先问你。

[![最新版本](https://img.shields.io/github/v/release/JNS0724/Viva?include_prereleases&label=%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC)](https://github.com/JNS0724/Viva/releases)
[![检查](https://github.com/JNS0724/Viva/actions/workflows/check.yml/badge.svg)](https://github.com/JNS0724/Viva/actions/workflows/check.yml)
[![平台](https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-macOS%20%7C%20Windows-5AA9FF)](#下载安装)
[![许可证](https://img.shields.io/github/license/JNS0724/Viva?label=%E8%AE%B8%E5%8F%AF%E8%AF%81)](LICENSE)

[下载](https://github.com/JNS0724/Viva/releases) · [功能说明](docs/features.zh-CN.md) · [系统设计](docs/system-design.zh-CN.md) · [开发](docs/development.zh-CN.md)

<img src="docs/images/demo.gif" width="880" alt="定时任务的全过程：说「周五下班前要交周报」，出现「要我定时做吗」卡片，点定时保存，在「定时任务」页查看安排">

<sub>真实应用的录屏：说一句 → 它提议定时 → 你点头保存 → 到点无人值守运行并直接把结果发回主对话。</sub>

</div>

> Viva 是个人项目，不是 DeepSeek 的官方产品。它基于 DeepSeek 开源的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh），可同时接入自定义提供方（兼容 OpenAI 或 Anthropic 接口）与 DeepSeek API。
>
> 设置中可独立切换界面语言（跟随系统 / 简体中文 / English）与外观主题（深海蓝深色 / 晴海瓷白浅色 / 跟随系统），不影响对话语言与当前会话。

## 为什么是 Viva

大多数 AI 助手要等你开口、让你守着跑完。可日常工作里真正费心的，往往是两件事：说过就忘的后续事项，以及一做起来就打断当前思路的多步杂活。

- **它会主动跟进**：从你说的话里听出以后要做的事，问你要不要定时；到点自动跑完，把结果送回主对话并通知你。
- **主对话不卡手**：主会话专注理解、检索背景与分派请求，调研、改文件、跑命令自动交给独立的后台会话；工作中随时插话，明确的新活走快速旁路直接派给后台。
- **始终在你的边界内**：定时只定你点过头的事，无人值守运行时凡需确认的操作一律拒绝；有风险的修改和命令先弹确认卡片问你。

## 亮点

### 要我定时做吗？

说「周五下班前要交周报，到时候帮我按上周的格式起草」，模型把要做的事写成自包含的提示词，那一轮下面出现一张卡片：什么时候、做什么一目了然。可以直接在卡片上点「修改」调整名称、要做的事或时间（只一次、每天、每周几、每月几号；模型给出的复杂 cron 也会按「自定义」保留并可编辑），点「定时」才会保存；之后想改时间、暂停或删掉，在对话里说一句就行。

<table>
<tr>
<td width="50%"><img src="docs/images/schedule-card.png" alt="「要我定时做吗」卡片：周报，每周五 16:00，支持定时、修改或不用"></td>
<td width="50%"><img src="docs/images/schedules-page.png" alt="定时任务子页面：查看已安排的周报定时，支持暂停、恢复或删除"></td>
</tr>
<tr>
<td align="center"><sub>提议定时：卡片上可直接修改时间与内容，点头才保存</sub></td>
<td align="center"><sub>定时任务页：集中管理接下来与已暂停的定时安排</sub></td>
</tr>
</table>

### 到点运行，结果直投主对话

到点时，提示词在创建该定时时的工作目录、单独的无人值守会话里按你选的权限档位运行；按该档位本该弹窗确认的操作直接拒绝，不会干等。它的回答直接送回主对话（附折叠回执与原文），同时发出桌面通知，点击即可回到 Viva。电脑休眠唤醒或应用重开时自动补跑错过的最近一次（失败最多重试 3 次）；在设置中开启「开机启动」后，Viva 可开机静默驻留托盘按时值守。

已安排的定时集中在独立的「定时任务」子页面里，与「后台」分开，随时查看、暂停、恢复或删除。

### 主对话调度、内联确认、过程全透明

主会话通过 `viva-routing` 路由每条提问与工作中插话：简单问答、应用内操作与受门控的只读快速查看直接回复；多步调研、跑命令和改文件委派给独立的后台会话（最多 5 个并发执行，等待你处理的任务自动释放执行槽位；拖入的非敏感小文本文件直接内联，任务附图自动透传），做完后汇总回传主对话。等待审批或提问的后台任务会直接在**主对话底部**展示卡片（也可在对话里直接代答或一键恢复中断任务），标题栏中央状态徽章与桌面岛只统计正在执行或等你的任务。

删文件、跑有风险的命令或改配置前，弹出橙色确认卡片写明操作与完整参数。输入框左下可随时切换模型、工作目录（默认沙箱目录「Viva 的文件」或任意项目文件夹）与四档权限（**仅可查看** / **工作区修改** / **自动**（实验） / **完全**）。点每轮回执上的「查看过程」，可在右侧抽屉只读查看每一步思考、工具调用，以及模型调用的完整提示词、消息角色和原始 JSON（凭据值不落盘、不显示）。

<table>
<tr>
<td width="50%"><img src="docs/images/approval.png" alt="主对话底部的确认卡片：运行命令删除 drafts 里的临时文件，支持允许或拒绝"></td>
<td width="50%"><img src="docs/images/agent-activity-detail.png" alt="右侧过程抽屉的模型调用只读详情：查看实际提示词、消息角色与原始 JSON"></td>
</tr>
<tr>
<td align="center"><sub>先问再动手：主对话与后台任务的敏感操作直接在对话底部确认</sub></td>
<td align="center"><sub>查看过程：每一步工具与模型调用的实际提示词、原始 JSON 只读可查</sub></td>
</tr>
</table>

### 对话、文件、桌面岛与双主题

<table>
<tr>
<td width="50%"><img src="docs/images/chat.png" alt="对话：本周进展按 Markdown 排版，有任务清单和表格"></td>
<td width="50%"><img src="docs/images/files.png" alt="文件页：右侧是工作区目录和本周进展.md 的预览"></td>
</tr>
<tr>
<td align="center"><sub>Markdown 流式排版、上下文用量与轮次刻度、改了重发、对话列宽可拖拽</sub></td>
<td align="center"><sub>只读工作区树（标记本轮改动文件）与 Markdown、高亮代码、CSV/TSV 表格、图片分页预览</sub></td>
</tr>
</table>

关掉窗口后 Viva 留在托盘里，屏幕上方留下桌面岛（可在设置中开关）：通过头像外圈动画与状态符号（处理中旋转环、确认 `!`、提问 `?`、完成 `✓`、出错 `×`、离线虚线环 `–`）一眼分辨状态，审批和单选提问直接在岛上点按处理。无论桌面岛是否开启，在任何程序里按 `⌘⇧Space`（Windows 为 `Ctrl+Shift+Space`）都能打开快捷输入，或把文件与图片拖给 Viva。内置开源可变字体，离线也不闪字；提供「深海蓝」深色与「晴海瓷白」浅色双主题，可跟随系统切换。

<img src="docs/images/desk-island.png" alt="桌面上的 Viva 岛：左边直接处理任务的命令确认，右边是按全局快捷键打开的输入框">

### 还有

- **今天**：首页「今天」卡片显示当天待跑的定时数量，点一下直达「定时任务」。
- **长期记忆（关于你）**：记忆在受监管的独立 worker 旁路进程中运行（异常或重启时主对话、后台任务与定时照常运行）。支持明确说「记住……」、摄取提问卡片中的回答与选择，以及后台按话题提炼每日记忆与多维度整理（Dream），维护 0ms 本地可用的常驻个人画像与按需单跳召回。以受管本地 Markdown 文件为单一事实源并保留原文依据与行级变更历史，可在「关于你」搜索、新建、查看原文、编辑、停止使用 / 恢复、撤销变更或删除（删除聊天或回退消息只改本地时间线）；`viva-memory` 插件同样可直接用于独立 DSH 与 DSH Web。
- **能力中心（技能 · MCP · 插件）**：对话里说一句即可接入 stdio / Streamable HTTP MCP 服务或存为 skill，密钥在专用本地卡片中加密填写、绝不经过模型；支持按 dsh 规则校验技能，从 Claude Code、Codex、`~/.agents`、本机 dsh 或任意文件夹导入技能，从本机 dsh、Claude Desktop、Claude Code、Cursor、Codex 导入 MCP；自带 `pnpm` 安装启停 dsh 插件、预检 Viva 兼容性，并支持加密配置公司私有源与目录搜索。
- **多模型接入与自适应模型池**：「设置 → 模型接入」并列支持自定义提供方（OpenAI Chat Completions / Responses、Anthropic Messages）与 DeepSeek API，拉取模型列表时自动识别读图能力（`读图` 标记）。配置多个模型后，后台任务、快速路由与记忆计算自动优先分配较空闲模型，遇 429 / 配额错误自动指数退避冷却；粘贴或读取图片时可自动切换到空闲视觉模型。
- **不确定就先问**：缺少会影响结果的关键信息且记忆里查不到时，弹出提问卡片给你选项，不靠弱线索乱猜。
- **回顾、单时间线与本地诊断**：`⌘F` / `Ctrl+F` 全文搜索（FTS5 trigram）与助手 `search_conversations` 历史检索（附 `viva://timeline/…` 跳转链接），按月日与类型（全部 / 后台任务 / 带文件 / 收藏）浏览话题与任务、单条消息收藏、跨目录任务看护、导出 Markdown、贴图目录迁移与清理；支持本机脱敏 JSONL 诊断日志、15 分钟临时详细日志开关与一键导出诊断 ZIP 归档。

## 它是怎么工作的

```mermaid
flowchart LR
  U["提问 / 工作中插话"] --> R{"主会话路由<br>viva-routing"}
  R -->|直接回答 / 应用操作| M["主对话 · 定时与能力卡片"]
  R -->|调研 / 命令 / 改文件| B["后台任务会话 · 自适应模型池"]
  B -->|内联审批 · 完成后回传| M
  M -->|你点「定时」| S["定时任务子页面"]
  S -->|到点无人值守运行| M
```

- **四层进程边界**：沙箱渲染进程（`src/renderer`，原生 TypeScript + DOM，无前端框架，内置本地可变字体与严格 CSP）只经契约校验过的 IPC 找 Electron 外壳进程（`src/shell`，窗口、托盘、桌面岛、全局快捷键与系统钥匙串）；外壳经本机回环 HTTP + SSE 连接不依赖 Electron 的 Node 后端进程（`src/backend`，事件内核 `app.db`、单一写入方历史与任务运行时、定时调度）；后端经 ACP 协议和插件通道驱动子进程 **dsh**，并监管独立的**记忆 worker**（独占记忆库、受管 Markdown 与检索索引）。
- **插件化契约**：主会话路由与模型池协调（`viva-routing`）、会话记忆摄取与检索（`viva-memory`）、过程记录（`viva-trace`）、插话（`viva-steer`）、任务与定时（`viva-tasks`）、历史检索（`viva-history`）、会话分叉（`viva-fork`）、权限（`viva-permission`）、提问（`viva-questions`）、配置（`viva-config`）、MCP（`viva-mcp`）与插件管理（`viva-plugins`）共 12 个 `viva-*` 插件按契约协作，不修改 dsh 本身；定时到期计算复用 `@deepseek-ai/dsh-schedule`。
- 详见 [系统架构设计](docs/system-design.zh-CN.md)、[主 Agent 路由设计](docs/agent-routing-design.zh-CN.md)、[记忆运行时解耦](docs/memory-runtime-decoupling.zh-CN.md) 和 [功能说明](docs/features.zh-CN.md)。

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

1. 打开 Viva，点首页「连接模型」，在「设置 → 模型接入」中添加自定义提供方或填入 [DeepSeek API key](https://platform.deepseek.com/api_keys)。
2. 直接说出你要做的事，比如「把工作区里的周报整理成摘要」或「清理临时文件」；多步读写会自动交给后台，敏感操作先看清对话底部的确认卡片再点「允许」。
3. 说一件以后要做的事并在卡片上点「定时」；可在「定时任务」页管理，到点后结果直接回到主对话。
4. 在「设置」中按喜好选择界面语言（跟随系统 / 简体中文 / English）与外观（跟随系统 / 深色（深海蓝） / 浅色（晴海瓷白））。

## 隐私与安全

- **密钥本机加密**：模型 key、MCP 凭据与私有插件源令牌均通过系统钥匙串保护的数据密钥（macOS Keychain / Windows DPAPI + AES-256-GCM）加密保存在本机，界面只显示末 4 位，绝不发给模型或写入事件库。
- **遵守 dsh 权限档位**：助手不问你就能做什么完全由所选 dsh 档位（仅可查看、工作区修改、自动、完全）与沙箱决定，Viva 不另加黑盒规则；定时任务无人值守运行时，凡需交互确认的操作一律拒绝。
- **数据留在本机**：对话、记忆文件与索引、后台任务、定时及脱敏诊断日志均保存在本机（字体亦随包离线内置），Viva 没有自建服务器。仅在调用模型、联网工具（内网网关下默认关闭 DeepSeek 联网搜索）或你主动接入的服务时访问网络。本地对话内容以明文存于 SQLite（开启 `secure_delete`）。

## 从源码运行

开发与打包需要 Node.js 24：

```bash
npm install
npm start                # 编译并启动应用
npm run typecheck        # 全仓 TypeScript 类型检查
npm test                 # 运行完整单元与集成测试
npm run test:fast        # 快速反馈测试子集
npm run smoke            # 启动真实 Electron 跑桌面端到端冒烟
npm run smoke:language   # 语言切换与桌面岛专项冒烟
npm run showcase         # 重新生成 README 截图与 demo.gif（需 ffmpeg）
npm run check:i18n       # 校验中英文文档配对、本地链接与哈希
```

打包、分层测试与内嵌 dsh 的细节见 [开发、打包与测试](docs/development.zh-CN.md)。

## 文档

- [功能说明](docs/features.zh-CN.md)：Viva 岛、工作中插话、后台任务、定时任务、能力（技能 / MCP / 插件）、多模型池、记忆、回顾等完整说明
- [开发、打包与测试](docs/development.zh-CN.md)
- [系统架构设计](docs/system-design.zh-CN.md)：外壳与后端双进程、回环协议、事件内核、存储、插件契约与容错恢复
- [主 Agent 路由设计](docs/agent-routing-design.zh-CN.md)：主会话请求路由、输出门控与插话快速旁路
- [记忆运行时解耦](docs/memory-runtime-decoupling.zh-CN.md) 与 [记忆 Owner 隔离](docs/memory-owner-isolation.zh-CN.md)
- [本地日志与诊断设计](docs/logging-design.zh-CN.md)
- [界面规范](docs/ui-guidelines.zh-CN.md)：深海蓝 / 晴海瓷白双主题、组件与角色状态规范
- [发版前的真模型验证](docs/live-check.zh-CN.md)

## 参与

欢迎在 [Issues](https://github.com/JNS0724/Viva/issues) 反馈问题或建议。提交 PR 前请在本机运行 `npm run typecheck` 和 `npm test`（改动文档需运行 `npm run check:i18n`，涉及主进程、dsh 生命周期、IPC、存储或打包的重大变更需运行 `npm run build` 与 `npm run smoke`）。每个 PR 会在 macOS 和 Windows 上执行类型检查、基础对话验证并构建原生安装包；完整源码测试、桌面冒烟与安装后验收由每日构建和发布工作流执行。

## 许可证

Viva 以 [MIT 许可证](LICENSE) 发布。

安装包内置的第三方软件遵循各自许可证（主要为 MIT、Apache-2.0、BSD 或 ISC，DeepSeek Harness 为 MIT）。完整清单、许可证原文和源码位置见应用内及每个 Release 附带的 `THIRD_PARTY_NOTICES.txt`：

- **Electron 和 Chromium**：许可文件随应用分发（`LICENSE.electron.txt`、`LICENSES.chromium.html`）。
- **LibreOffice（MPL-2.0）**：声明中标明源码仓库与提交，相关补丁随包附带。
- **libvips（LGPL-3.0）**：独立可替换动态库，声明中标明版本与源码地址。

你也可以在 [Issues](https://github.com/JNS0724/Viva/issues) 中索取上述对应源码。

## 国际化与外观

「设置 → 语言」支持跟随系统、简体中文、English；「设置 → 外观」支持跟随系统、深色（深海蓝）、浅色（晴海瓷白）。切换立即生效，不重启会话、不改写已有对话内容。项目文档提供中英双语并由 `npm run check:i18n` 校验同步；维护方式见 [开发：国际化](docs/development.zh-CN.md#国际化)。
