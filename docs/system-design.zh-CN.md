# 系统架构设计

[English](system-design.md) | 简体中文

**记忆可用性。** 记忆在受监管的旁路进程运行。记忆不可用时，主对话、后台任务、结果汇报和定时安排仍可继续。删除聊天和回退编辑只修改本地时间线。见 [记忆 owner 隔离](memory-owner-isolation.zh-CN.md)。

## 1. 概述

Viva 是一个桌面 AI 助手：Electron 应用，对话由内嵌的 dsh（DeepSeek Harness）经单通道本地宿主协议驱动。2026-11 的重构把它拆成两个进程，让后端可以单独演进，将来迁到云上。

这次重构要达到四个目标：

- **前后端拆分**：外壳只管桌面，其余都在后端进程。后端运行时不碰 Electron，对外只说一套协议。
- **事件驱动**：进入后端的每个输入都是一个信号，每次状态改动都和一条带序号的事件在同一个事务里写入。
- **开放插件**：删掉自研的消息源，改为加载 dsh 插件，用户直接复用 dsh 的插件生态。
- **为云化留口子**：页面、外壳和后端之间只传内容和 id，不传本地路径；协议现在走回环加令牌，以后换成 HTTPS 加账号令牌即可。

第 2–4 节讲结构和机制，第 5–8 节讲数据、插件、安全和容错，第 9 节讲代码怎么守住这些边界，第 10 节是没做完的和下一步。

## 2. 总体结构

Viva 由四部分组成，每一部分只和相邻的部分说话。页面只通过 IPC 找外壳，外壳只经回环协议找后端，后端只经一条双向鉴权的本机 `node:net` 单通道协议找 dsh（子进程 IPC 仅用于一次性启动引导）。

```mermaid
flowchart TB
  pages["<b>页面</b>（渲染进程）<br/>主窗口和桌面岛 · 沙箱隔离，没有 Node"]
  subgraph shell["外壳进程 · src/shell（Electron 主进程）"]
    s1["<b>窗口与桌面</b><br/>窗口、托盘、桌面岛、快捷键<br/>通知、对话框、系统 shell"]
    s2["<b>转发与校验</b><br/>页面调用按契约校验后转发<br/>执行后端发来的宿主调用"]
    s3["<b>密钥与看护</b><br/>钥匙串保护的数据密钥<br/>后端意外退出后自动重启"]
  end
  subgraph backend["后端进程 · src/backend（Electron 以 Node 运行，不导入 electron）"]
    b1["<b>事件内核</b><br/>信号 → 路由 → apply<br/>改动和事件同一事务写入"]
    b2["<b>对话与后台任务</b><br/>conversation-session：屏幕上的话题<br/>TaskRuntime：任务的唯一写者<br/>历史、设置、模型、记忆客户端"]
    b3["<b>定时与副作用队列</b><br/>schedule-runs、无人值守的运行<br/>副作用队列"]
    b4["<b>dsh 宿主桥接</b><br/>dsh-lifecycle 启动和重启 dsh<br/>dsh-bridge、dsh-operations、dsh-task-sessions"]
  end
  subgraph dsh["dsh 进程（后端的子进程）"]
    d1["<b>Viva 自带插件</b><br/>13 个 viva-*，经 viva-host 单通道通信<br/>记忆插件持有 owner，过程插件写过程库"]
    d2["<b>用户插件</b><br/>经插件管理器安装<br/>运行中即可启停"]
    d3["<b>工具与沙箱</b><br/>dsh 的档位与沙箱<br/>需要时经用户授权"]
  end
  pages -- "IPC：每个调用按契约校验" --> shell
  shell -- "回环 HTTP（令牌、序号）<br/>rpc · control · blob · image" --> backend
  backend -- "SSE（编号、mark）<br/>宿主调用 · 断线补发" --> shell
  backend <-->|"单通道本机 IPC（node:net JSON-RPC 2.0）"| dsh
```

- **页面**（`src/renderer`）：主窗口和桌面岛，跑在沙箱里，没有 Node。只负责显示和交互，状态由后端推送。
- **外壳**（`src/shell`，Electron 主进程）：应用的生命周期、窗口、托盘、桌面岛、快捷键、通知、对话框和系统钥匙串。它把页面的调用校验后转给后端，并执行后端要桌面做的事。
- **后端**（`src/backend`，Electron 以 Node 身份运行的子进程）：负责事件内核、历史、任务、定时、设置、模型、插件管理，以及记忆客户端和 worker 监管，不持有在线记忆 owner。`dsh-lifecycle.ts` 启动和重启 dsh，`dsh-bridge.ts` 管进程、MCP 和屏幕上的会话，`dsh-operations.ts` 管进行中的 prompt，`dsh-task-sessions.ts` 管任务的会话。这些模块的创建、连线和关闭由 `compose.ts` 负责；它自己仍协调一部分功能（设置、MCP 变更、定时）。它运行时不导入 `electron`，桌面能力只通过 `HostCapabilities`（`src/backend/host.ts`）拿到。
- **dsh**（后端的子进程）：真正跑对话的 agent，基于 `@deepseek-ai/dsh-base` 加载 13 个 Viva 自带插件和用户装的插件。`viva-host` 直接驱动 `@deepseek-ai/dsh-agent` 并承载统一本地 IPC 通道；`viva-memory` 在这里观察会话事件并查询独立记忆 worker；独立 DSH 和 DSH Web 使用同一插件与记忆核心，无须 Viva 后端。

这样划分的好处是，后端没有任何按桌面写死的代码。以后把它搬到云上，只需要换掉两端之间的传输和鉴权，见第 10 节。

## 3. 进程间通信

外壳和后端之间走本机回环 HTTP 加 SSE，只有启动消息走子进程的 IPC 通道。协议定义在 `src/backend/wire.ts`，外壳侧的客户端是 `src/shell/backend-client.ts`。

**启动。** 外壳用 `fork` 把 Electron 以 Node 身份启动（`ELECTRON_RUN_AS_NODE`），入口是 `src/backend/server.ts`。启动消息经 IPC 通道发过去，带着令牌、数据密钥、数据路径、语言，以及后端要同步读取的桌面状态（镜像）。这些不放进环境变量，因为 dsh 是后端的子进程，会继承环境。后端就绪后回一条 `ready`，带上端口和它注册的通道列表。

**接口。** 只监听 `127.0.0.1`，每个请求都要带 Bearer 令牌，Host 头必须是服务器自己的地址：

| 接口 | 方向 | 用途 |
| --- | --- | --- |
| `POST /rpc/<channel>` | 外壳 → 后端 | 页面在某个通道上的调用，外壳校验后转发 |
| `POST /control/<op>` | 外壳 → 后端 | 外壳自己的调用：启动 dsh、更新镜像、关闭等 |
| `POST /blob` | 外壳 → 后端 | 先上传字节（粘贴的图片），调用里只传 id |
| `GET /image?url=` | 外壳 → 后端 | `viva-image://` 图片，由后端从图片目录读出 |
| `GET /events?since=&after=` | 后端 → 外壳（SSE） | 后端要桌面做的事（宿主调用）；重连时先补发 `since` 之后的事件，再补发 `after` 之后的宿主调用 |
| `POST /host/<id>` | 外壳 → 后端 | 对带 id 的宿主调用的回答（对话框选了哪个文件） |
| `POST /callback/<id>` | 外壳 → 后端 | 稍后才发生的回调，比如通知被点了 |

**编码。** 参数和回答是 JSON。字节在回答里写成 `$bytes`（base64）；数组里省略的参数写成 `$undefined` 标记，不变成 `null`，否则后端的可选参数校验会拒收。

**调用顺序。** 每个调用带一个序号（`x-viva-seq`）。后端按外壳发出的顺序开始执行，但不等前一个结束，和原来 `ipcMain` 在同一进程里的行为一致。某个序号迟迟不到，5 秒后跳过。服务器不主动关闭空闲连接；客户端复用的连接刚好断掉时，用同一个序号重发一次。

**推送与回答的顺序。** 推送走 SSE，回答走另一条连接，到达顺序没有保证。所以后端给每个宿主调用编号（`n`），每个回答都带 `mark`，即回答时最后一个宿主调用的编号。外壳先把编号不大于 `mark` 的调用执行完，再把回答交给页面；最多等 5 秒。这样页面不会先拿到回答，后收到在它之前发出的推送。

开销（macOS，本机）：普通调用往返 p50 0.05 ms、p95 0.1 ms；266 KB 的回答 p50 2.6 ms。

## 4. 事件内核

后端的每个输入都是一个信号，每次状态改动都走 `apply`：改动和一条带序号的事件在同一个事务里写入 `app.db`。实现在 `src/backend/event-core.ts`。

**信号。** 信号的种类是一个封闭联合。路由表对每种信号都要有一个处理函数，漏掉一种就通不过类型检查。现在的信号：

| 信号 | 从哪里来 | 交给谁 |
| --- | --- | --- |
| `chat.said` | 用户在对话里发了话（`agent:prompt`） | 直接进 dsh 会话，不经过模型分类 |
| `user.command` | 页面上除查询以外的操作（`src/backend/commands.ts`） | 那个通道原来的处理函数 |
| `agent.turn_ended` | 前台一轮结束 | 送出等着的任务结果 |
| `agent.task_ended`、`agent.task_waits` | 后台任务的一轮结束；开始或不再等用户 | TaskRuntime（`task-runtime.ts`）记下怎么结束的；结果送回对话 |
| `system.woke` | 电脑唤醒或解锁 | 补跑期间到点的定时（`schedule-runs.ts`） |
| `window.foreground` | 窗口回到前台 | 目前没有用处（太频繁，不记事件） |

**命令与查询。** IPC 契约里每个通道在定义处标明是不是查询（`read(...)`）。查询直接交给处理函数；其余通道都是命令，先记成 `user.command` 信号，再交给处理函数。命令失败了也留着记录，因为用户确实做了这件事。

**`apply` 与事件表。** `apply(kind, data, write)` 在一个事务里执行写入，再往 `app_events` 插一行；写入抛错就两样都不留。嵌套的写入用 savepoint，内层失败只撤回自己。推给窗口的每条消息都带序号：存下的事件用它自己的，流式文字这类临时推送带最新的序号。事件表只留最近 100,000 条，序号不会重复使用。

**存储的写操作。** 历史和定时的存储都套一层 `journaled`（`src/backend/journal.ts`）：列出的写操作经过 `apply`，读操作原样穿过。什么都没改的写入（返回 `false`、`0` 或 `null`）不记事件。主对话历史也由后端单一写入方（`src/backend/foreground-history.ts`）维护：用户输入、插话、流式回复、问题回答、任务回报和回合回执直接经 `historyDb.commit` 增量落盘，不再由前端全量回写；快照、加载与回退只返回尾部窗口（`CONVERSATION_WINDOW_MESSAGES = 200`），前端在空闲回合结束时按滑动窗口裁剪旧消息。后台任务只有一个写入方 TaskRuntime（`src/backend/task-runtime.ts`），只在它自己的变化里写：`task.started`、`task.restarted`、`task.ended`、`task.closed`，都带 `taskId` 和这次运行的 `runId`。任务结束时，保存它说的话、记下怎么结束的、记 `task.ended`，在同一个事务里完成，保存失败整个事务也失败；推给窗口的快照等事务提交之后才发。失败的变化在内存里也撤回（任务的状态、说过的话），dsh 只报一次结束，所以没记下的结束会再试（1、5、30 秒后，之后每 60 秒），只要那次运行还是这个任务当前的运行，期间 dsh 重启也照样再试；记下以后才把结果送回对话。信号记不进库时，任务的结束和等待照样交给 TaskRuntime（`task-signals.ts`）。这次运行的 `runId` 随任务一起存下，重启后照样恢复。每次运行都从同一个入口 `reserveRun` 开始：新建、接着问、接着做，都在任何等待之前先预留 5 个名额中的一个，运行存下或失败后再交还，所以同时开始的几次运行不会一起越过上限；同一个任务同一时刻只开始一次新运行。任务的开始没能存下时，dsh 为它建好的会话会被放掉；如果 Viva 恰好在这之间退出，那个会话就留给 dsh，没有任务持有它。

**只记形状，不记内容。** 事件从不记用户说的话或模型写的内容：

- 存储的写入只记 id、数字和开关；其余文字只记长度，列表只记条数。id 的判断规则是：由字母、数字和横线组成，含至少一个数字，长度至少 6。
- 命令信号只记通道名和参数的类型、长度，文字一律只记长度。`settings:save-key` 的参数就是 API key，这条规则保证它不会写进数据库。
- `chat.said` 只记字数和图片数。

## 5. 数据存储

后端把应用数据写入 `app.db`；`viva-memory` 的 Node owner 在 dsh 进程中独占在线记忆根目录。Viva 将它配置为应用数据目录下的 `memory/`（macOS 应用数据目录为 `~/Library/Application Support/Viva`）；独立插件可配置 `dataRoot`，缺省使用 `$DSH_HOME/memory`。SQLite 使用 `node:sqlite`，开 WAL 和 `secure_delete`。

| 文件 | 内容 | 谁写 | 事件 |
| --- | --- | --- | --- |
| `app.db` | `app_events`、`meta`；定时（`schedules`，以及还没跑完的 `schedule_runs`）；历史（`conversations`、`messages` 及全文索引、`stars`）；留给下次启动的后台任务（`background_tasks`）；还要在外面做的事（`effects`，§11.4）；对话里的结果记录（`report_records`，§11.5）；主对话的请求、决策和动作（`routing_requests`、`routing_decisions`、`routing_actions`，见[路由设计](agent-routing-design.zh-CN.md)第 12 节） | 后端 | 和写入在同一个事务里 |
| `memory/memory.db` | 核验过的原文与版本、文档目录和来源映射、操作与变更回执、停用和遗忘记录、daily/dream 工作、检索索引及文件清理回执 | 记忆插件持有的 Node owner | 提交后通过宿主通道通知 Viva，供记忆页刷新 |
| `memory/memory-files/` | 会话记录、`daily/` 笔记与日索引、`digest/` Markdown 文档 | Node 文件适配器，经文档 journal 写入 | journal 协调文件发布与 SQLite 回执，崩溃后恢复 |
| `trace.db` | 每轮的“过程”：工具调用、思考和每次模型调用的完整提示词 | 过程插件（dsh 进程） | 无 |
| `settings.json`、`models.json`、`mcp-servers.json`、`preferences.json` | key、模型提供方、MCP 服务器、偏好 | 后端 | 无 |
| `data-key.bin` | 加密 key 用的数据密钥，由系统钥匙串加密 | 外壳 | 无 |

**记忆的四层。** 契约层定义请求类型与校验。核心层负责文件读写和 Dream。Node 适配层提供 SQLite、Markdown 和索引。DSH 适配层观察已持久化的会话事件，并在时限内检索上下文。Viva 通过宿主通道使用独立 worker，聊天历史由自己写入 app.db。[记忆进程隔离](memory-owner-isolation.zh-CN.md)

**文件写入与读取。** 会话摄取先保存用户原文，再按完成轮次生成 daily 笔记。Dream 从有变化的文件中提取候选记忆，仅在输入过大时拆批。依据含糊的候选会跳过，本轮继续处理后续候选。每次提交草稿前，核心都会核对原文跨度、授权范围、预期版本和操作回执。改写已有 digest 结论时才额外调用模型二审。新建 digest 和仅补充来源的更新也经过核心校验。标签是可选步骤，打标失败仍保留本轮已完成的进度。明确的「记住」和管理页编辑共用文件服务。检索结合全文、配置的本地向量及 personal、procedure、wiki 三个文档桶之间的链接，索引可以重建。

「关于你」的「记忆」区域显示 Dream 的当前状态和上次处理有变化日记的时间。检查时无新日记会单独记录检查时间。「立即整理」复用夜间定时整理的后台任务。

**请求与恢复。** 记忆服务不可用时，聊天、任务、汇报和定时照常运行。重连后从已保存的 DSH 事件游标继续摄取。自动注入排除当前会话生成的日记。Viva 的记忆写入、显式检索和自动注入使用同一份全局记忆。独立 DSH 的作用域独立配置。日记和 Dream 在提交前复核读取时的内容版本与使用版本。

**停用、撤销与删除记忆文件。** 每篇日记或摘要各有一个启用开关。停用后仍可在「关于你」查看和重新启用。支持撤销的编辑保留撤销入口。删除记忆只清理选中的文件及其索引，原聊天和其他记忆保留。独立 DSH 提供 `/memory-forget <id>`。删除或回退编辑聊天只改动本地历史。

**key 的加密。** 系统钥匙串（Electron `safeStorage`：macOS 用钥匙串，Windows 用 DPAPI）只在外壳里用得到。外壳用它保护一把随机的 32 字节数据密钥，启动时经 IPC 通道交给后端；后端用它做 AES-256-GCM 加密（`src/backend/envelope.ts`）。钥匙串打不开密钥文件时，把它改名留着，再生成新的，原来加密的 key 要重新填。钥匙串不可用时拒绝保存 key，不会退回明文。

**记忆存储版本。** 插件与 SQLite 契约为 v12。空数据目录会初始化新库。不兼容的记忆库留在磁盘，worker 报告不可用。Viva 升级使用用户自行清理后的数据目录。

## 6. dsh 与插件

Viva 不改 dsh，只通过插件和配置层定制它。dsh 是后端的子进程，用应用自己的 Electron 运行，home 在应用数据目录的 `dsh/` 下；用户自己的 `~/.dsh` 平时不读不写，只有用户主动导入时才读。

**启动入口。** dsh 由应用自己的入口 `src/backend/dsh-entry.ts` 启动，它调用 dsh 导出给安装方的 `runCli`（`@deepseek-ai/dsh/lib/bin.js`）。启动前，后端经子进程 IPC 发一条一次性引导消息 `viva_launch`（`src/backend/dsh-launch.ts`），内容是插件管理器用的 pnpm、它带的参数（把 pnpm 知道的每个 scope 都指到公司源）、只给这个 pnpm 的环境变量（dsh 的 `packageManager`），以及 `viva-host` 连接本机单通道 socket 所需的端点和随机鉴权令牌（收到后 `dsh-entry.ts` 立即 `unref` 父子进程 IPC，运行期消息全部走 `node:net` 单通道，子进程 `stdin` / `stdout` 保持空闲）。公司插件源的令牌就走这条路，不放进 dsh 的环境变量：同一用户的其他程序能读到 dsh 的环境，代理执行的命令也会继承它。入口 10 秒内没收到这条消息，就按 dsh 自己的方式启动。设置了 `DSH_BIN` 时直接运行它，不经这个入口。

**自带插件。** 13 个 `viva-*` 插件随应用发布（清单在 `src/backend/app-plugins.ts`）。每个插件声明一个带版本的约定，应用启动时检查版本对不对：

| 约定 | 插件做什么 |
| --- | --- |
| `host` | `viva-host`：单通道宿主桥接插件，直接驱动 `@deepseek-ai/dsh-agent` 会话生命周期（新建、恢复、关闭、模型切换、提问、取消、插话 `session.steer`、回退分叉 `session.fork`）、门控后的流式事件与工具状态、权限审批、后台回报落盘核实（`report.status` / `report.event`），并为其它自带插件提供复用的 `plugin.message` 端口 |
| `memory` | 独立 owner、会话摄取、文件写入/遗忘/检索、daily/dream、有时限的上下文检索；宿主通道供 Viva 客户端访问 |
| `trace` | 把每轮的工具调用、思考和模型请求记进 `trace.db` |
| `tasks` | 后台任务的查询工具（`list_background_tasks`、`get_background_task`、`get_session_state`、`answer_background_task`）和定时的工具（`schedule_create`、`schedule_list`、`schedule_update`、`schedule_delete`）；范围由后端按会话限定（主会话可跨工作目录查询全部后台任务并按可选 `cwd` 过滤，后台任务只能查询自身；定时任务仍限定在当前项目）。开始、停止任务和给任务发话不是工具，由主会话的路由决定交给后端去做（§11.1） |
| `history` | 让模型查以前的对话 |
| `stream` | `viva-routing`：主会话的请求路由（[路由设计](agent-routing-design.zh-CN.md)）。把主会话收窄到路由、上下文和应用设置的工具，并换上主会话的人设；`commit_route` 的决定经 `viva-host` 交给后端（`request-runtime.ts`）接受和执行；向 `viva-host` 注册输出门控，只显示获准回答的文字 |
| `questions` | 模型向用户提问的卡片（后台任务与澄清工具共用） |
| `steer` | `viva-steer`：在每步发送前将传输层 `【Viva 元数据：…】` 剥离写入 `UserMessage.source`，并在非用户轮隔离 `web_search` 的历史提问上下文（插话和后台回报核实由 `viva-host` 直接承载） |
| `config` | 模型在对话里接入 MCP 服务器、新建或安装 skill，经用户批准 |
| `permission` | 用户选的权限档位（完全、自动、工作区修改、仅可查看），用到 dsh 打开的每个会话；各档位允许什么完全由 dsh 的沙箱和审批预设决定，应用不另加规则 |
| `plugins` | dsh 插件管理器的入口，供「能力 · 插件」使用 |
| `mcp` | `viva-mcp`：用户的 MCP 服务器交给 dsh 的 MCP 管理器（`dsh-mcp-manager`），整个 dsh 只连一次、各会话共用，而不是每个会话各连一遍。应用在插件启动时和每次改动时把整组服务器经单通道发过去（`mcp-desk.ts`），密钥只在内存里；插件逐个注册，状态变化报回应用，「能力 · MCP」显示并能「重试」 |
| `worktree` | `viva-worktree`：为并发后台会话在 `.agents/worktrees/` 下分配隔离 Git 工作树，并拦截跨工作树的写入 |

各插件与应用之间的调用与通知统一复用 `viva-host` 建立的双向鉴权本机 `node:net` JSON-RPC 2.0 单通道（`src/shared/dsh-host-protocol.ts`、`src/shared/node/dsh-ipc-transport.ts`），按各自约定的消息格式通信（如 `plugins/tasks/lib/channel.ts`），共享同一条有序流与写缓冲背压。

**两层配置。** 应用每次启动都重写 `$DSH_HOME/viva.patch.yml`，用 `--patch` 叠在最上面。里面是人设、自带插件（按入口文件的 file URL 加载，不进 profile 的依赖列表）、插件配置，以及原样重述的 dsh-base 安全行。profile 自己的 `cordis.patch.yml` 留给用户和 dsh 的插件管理器，应用只在它不存在时写一个空的 `[]`。所以组合包和用户层都改不掉应用的安全行。

**用户插件。** 消息源已经删掉；外部消息和其它能力都来自用户安装的 dsh 插件。「能力 · 插件」（hub 里和设置并列的一页）用应用自带的 pnpm 11 安装、启用和移除插件，模型也可以在对话里提出安装，由用户在授权卡片上批准。`hmr` 是打开的，插件在 dsh 运行中就能启停。

**什么做成插件。** 只有要用到 agent 内部的能力才做成 Viva 自己的插件：每一步之前注入内容、跟会话绑定的状态、不需要授权的原生工具、复用模型、执行前拦截。其余放在 ACP 层或 app 里。dsh 还是 0.2.x 的候选版，插件用的是它自己的接口，插件越多，将来换 ACP agent 的代价越大。这条标准只管 app 自己的插件；用户装的插件是有意和 dsh 生态绑定。

**约定检查。** `APP_PLUGINS` 列出每个插件的名字、目录、约定和配置；插件在 `package.json` 里声明约定，如 `"viva": { "contract": { "memory": 8 } }`。启动前 `resolvePlugins` 检查插件存在、`package.json` 可读、名字一致、约定版本和 dsh 版本完全匹配；不通过的插件不写进 profile，原因显示在「能力」页。过程库记录 `meta.contract_version`。记忆 Node 存储在 owner 打开数据库前检查 SQLite `user_version`，不匹配就拒绝。

**各插件用到的 dsh 接口。** `memory`：会话事件、agent/pre-step、systemPrompt、tools.register、持久化和独立 DSH 的记忆命令；`trace`：agent/turn-stopping、agent/assistant-stream、session/event、session.eventAt；`stream`（`viva-routing`）：agent/created、agent.ctx.tools.restrict、agent.ctx.plugin（dsh-persona）、tools/pre-execute（在审批之前）、tools.register、agent/pre-step、agent/turn-stopping、agent/status、agent/assistant-stream、session/event、agent/disposed、llm.stream；`plugins`：ctx.pluginManager；`mcp`：ctx.mcpManager（register、list、restart）、mcp-manager/status。记忆 owner 不可用或自动检索超时，模型请求照常继续。

**会话准备。** 新话题先显示空输入框，准备期间可以打字，发送要等准备好。最多提前准备一个独立的空会话，120 秒没用就作废。会话不带自己的 MCP 服务器：用户的服务器由 `viva-mcp` 交给 dsh 的 MCP 管理器，整个 dsh 只连一次、各会话共用（单例服务器也只起一个进程）。连接在后台进行，每次尝试最多 30 秒，失败按退避自动重连；一个服务器卡住或坏掉只会让它自己的工具暂时没有，不会拖住会话的创建，也就不会拖慢 commit_route 交给后台任务。计时：后端设 `VIVA_SESSION_TIMING=1`，页面设 `localStorage.setItem('viva:session-timing', '1')`，只记阶段、耗时和结果，不记提示词和 MCP 配置。

**升级 dsh 时要复查。**

- `viva-host` 与 `viva-routing` 依赖 dsh 的内部事件，直接驱动 `@deepseek-ai/dsh-agent`（dsh 固定在 `0.2.2-rc.2`）。升级后用真实 dsh 和延迟 SSE 重跑 `test/stream-runtime.test.ts`：第一段文字要先于回答完成到达，取消要保留已提交的部分；再跑 `test/tasks-routing-dsh.test.ts`：第一步组装前已经收窄。门控撤销或流式通道中途失败时，撤回这次调用的临时内容，这次调用以错误结束，避免路由步骤的文字漏出。
- 升级 DSH 后检查记忆通道。确认删除的文件不会在新检索中出现，已有聊天仍可恢复，记忆 worker 离线时聊天照常运行。

**几项定下来的取舍。**

- 人设是个人工作助手，不用 ACP 模板的编程 agent 身份；测试检查发给模型的请求。
- 不用 `dsh-time-context`：在 ACP 下没有浏览器时区，它会反复让模型确认日期。今天的日期由记忆插件注入。
- 应用不在 dsh 的权限之上另设规则：dsh 不会为 MCP 工具请求授权，发送类工具（发邮件、发消息等）照常执行；「只起草、由用户自己发」只是人设里的要求，没有硬性拦截。
- 其它模型复用 llm-pi-ai（OpenAI Chat Completions、OpenAI Responses、Anthropic Messages），不另写插件。

## 7. 安全边界

每一层只拿到它用得着的东西，外来的输入在进入处与使用处各校验一次。

| 边界 | 做法 | 守着它的代码或测试 |
| --- | --- | --- |
| 页面 → 外壳 | 页面只能用 IPC 契约里的通道，参数按 zod schema 校验，不合就在外壳拒收；页面开 `contextIsolation`、`sandbox`，不开 Node | `src/shared/ipc-contract.ts`、`test/ipc-contract.test.js` |
| 外壳 → 后端 | 后端按同一份契约再校验一次，处理函数还要检查值的含义（id 是否存在、路径是否在工作区内） | `src/backend/server.ts`、各 `*-ipc.ts` |
| 回环接口 | 只监听 `127.0.0.1`；启动时随机生成 32 字节令牌，用常量时间比较；检查 Host 头挡住 DNS 重绑定；JSON 请求最大 32 MB、字节上传最大 64 MB | `src/backend/rpc-server.ts`、`test/backend-wire.test.ts` |
| 系统钥匙串 | 只在外壳里用；后端只拿到一把数据密钥，经 IPC 通道传过去，不进环境变量，所以 dsh 继承不到 | `src/shell/data-key.ts`、`test/envelope.test.ts` |
| 后端与 Electron | 后端运行时不导入 `electron`，桌面能力只通过 `HostCapabilities` 拿到；也不加载 `src/shell` 的任何东西 | `test/backend-boundary.test.ts` |
| 事件表 | 事件只记 id、数字和文字长度；命令参数一律只记形状，API key 不会写进 `app.db` | `test/commands.test.ts`、记忆组冒烟测试（检查 `app.db` 及其日志文件里查不到 key） |
| dsh 的环境 | 给 dsh 的环境去掉所有 `DSH_*`、`DEEPSEEK_*`、`ELECTRON_*`、`VIVA_*`，再放进应用设定的值 | `src/backend/dsh-runtime.ts` |
| 工作区文件 | 页面只能看工作区里的文件；`../`、绝对路径和指向工作区外的链接都被拒绝 | `src/backend/workspace-files.ts` |
| 主会话的工具 | 主会话只拿到路由、上下文和应用设置的工具；每次调用在 DSH 请用户审批之前按分层再判一次；应用变更要本轮已接受的 `app_action` 放行，一次放行一次调用 | `plugins/routing/lib/policy.ts`、`test/tasks-routing-dsh.test.ts` |

已知的缺口：用户安装的 dsh 插件和 dsh 跑在同一个进程里，拥有用户的文件权限。沙箱只管工具调用，不管插件本身，所以装插件等于信任它。

## 8. 生命周期与容错

后端和 dsh 意外退出时都会自动重启，等待时间依次是 1、3、10 秒；两分钟内前三次退出会重试，第四次放弃。退避规则是同一个函数，放在 `src/shared/restart-delay.ts`。

**启动。**

1. 外壳取得单实例锁；再次打开 Viva 只会切回已有的窗口。
2. 外壳读出或生成数据密钥，启动后端进程，最多等 60 秒的 `ready`。
3. 后端打开 `app.db` 和事件内核，再打开各存储、注册通道、接上信号路由，然后开始监听。
4. 外壳连上事件流，把各通道转发过去，创建窗口。
5. 页面加载完，外壳让后端启动 dsh。

**后端意外退出。** 由 `src/shell/backend-keeper.ts` 处理：

- 按退避规则重新启动后端；重启时启动失败，算作又一次崩溃。
- 新后端起来后窗口重新加载，页面加载完再启动 dsh，和刚启动时一样。对话存在 `app.db` 里，不会丢。
- 重启期间页面的调用先等着，最多 20 秒，超时就告诉页面“后端正在重启”。
- 放弃时弹窗说明，然后退出。

**事件流断线。** 后端还在、只是 SSE 断了，外壳 1 秒后重连，`since` 取最后见到的序号，后端先补发之后存下的事件。不论有没有监听者，后端都保留最近 10,000 个带编号的宿主调用；外壳重连时 `after` 取它执行过的最后一个编号，之后的调用按顺序送达，包括没人监听时发出的、以及连接断开时写进旧连接的，外壳每个只执行一次。第一次连接不补发存下的事件，但会收到连接前发出的宿主调用。

**dsh 的生命周期。** `src/backend/dsh-lifecycle.ts` 唯一拥有运行实例、generation、重启计时器、崩溃记录和退出标记。`compose.ts` 提供实例创建与连接、对话就绪、任务断开和错误展示的回调；配置、历史和任务状态仍由原模块负责。

- 同时发来的启动请求合用一次连接。停止立即撤销这一代的事件和启动结果；创建后、连接前收到停止，也不再连接。
- 换 key 或增删模型时，等待旧实例真正释放，新的才会创建。启动失败也先清理实例；释放失败会明确阻止替换。
- 实例退场时明确结束正在运行的前台轮，清除忙碌和等待状态，设置变更触发的有意重启也如此；这一轮的路由请求同时结束（[路由设计](agent-routing-design.zh-CN.md)第 11 节）。换 key 时先结清旧话题，再创建新话题；结清不依赖已被过滤的旧实例事件。
- 意外退出按上面的退避重启并接回当前对话；旧 generation 的退出不会触发新一次重启。退出标记会撤销待执行重启并禁止再启动。
- 退出等待最多 5 秒；超时只结束等待，真实释放仍是之后启动必须通过的屏障。

这些约束由 `test/dsh-lifecycle.test.ts` 用假实例和可控时钟验证；冒烟验证真实 dsh 的崩溃、后台任务回报和重启恢复。`test/smoke/lifecycle.spec.ts` 专门验证前台反问中更换模型、清除 key，之后能开新话题并收到后台结果回报。

**对话选择。** `src/backend/conversation-session.ts` 拥有当前历史段、目录、一次性携带记录和会话切换准入。历史和重来通过选择回调执行，闸门覆盖数据库写入与段落提交，session id 相同也如此。准备到一半的新话题失败后保持阻止准入，直到重试或状态核对完成；保存元数据不能重新放行。切换无论怎样结束，都会唤醒等着它的任务回报。对话的推送带着发起时的历史段和会话，切换提交期间窗口先把它们攒着，之后只放行所选话题的（`src/renderer/agent-events.ts`）。`test/conversation-session.test.ts` 以真实历史库、效果队列和 IPC 处理器验证这些契约。

**退出。** 外壳在 `before-quit` 里叫后端关闭：后端停掉 dsh（先关输入，1.5 秒后结束整棵进程树，Windows 上用 `taskkill /T`），关闭数据库，再退出。后端 10 秒内没退出就被杀掉。外壳断开时，后端也会自己关闭。

## 9. 源码布局与守护测试

目录和进程一一对应，依赖只允许从外壳指向后端，不允许反过来；这条规则由测试检查，不靠约定。

| 目录 | 放什么 | 规则 |
| --- | --- | --- |
| `src/shell` | 外壳模块：入口 `main.ts`、窗口、托盘、桌面岛、快捷键、后端的客户端和 keeper、数据密钥、图片协议的注册 | 运行时只引用后端的 `wire.ts` 和 `envelope.ts`；其它后端模块只引类型 |
| `src/backend` | 后端的入口 `server.ts`、组装 `compose.ts`、事件内核、各存储和通道、`dsh-bridge` 等 | 运行时不导入 `electron`，不加载 `src/shell` |
| `src/shared` | 两个进程和页面都用的代码：IPC 契约、单通道宿主协议、i18n、图片 id、重启退避 | 不用 Node，页面也能跑 |
| `src/shared/node` | 两个进程和宿主插件共用的 Node 代码：应用根目录计算、单通道 JSON-RPC 传输与鉴权引导 | 页面的 tsconfig 不包含它 |
| `src/renderer`、`src/preload` | 页面和预加载脚本 | 后端推来的东西只从一处进：`agent-event-decoder.ts` 把它解成封闭的 `AgentEvent` 联合，不认识的帧直接拒掉；action 也是封闭联合。状态在 `*-state.ts`（纯函数），IPC 在 `*-actions.ts`，DOM 用 `h()` 搭，不写 `innerHTML` |
| `plugins/*` | 13 个自带 dsh 插件 | 按各自的约定经单通道和应用通信 |

守住这些边界的测试：

- `test/backend-boundary.test.ts`：从 `src/backend/server.ts` 出发遍历后端的模块树，确认没有运行时 `electron` 导入，也没有 `src/shell` 的文件；检查外壳只引用 `wire.ts` 和 `envelope.ts`；确认 `src/main` 不再存在。
- `test/module-boundaries.test.ts`：功能模块不能反向导入 `app.ts` 或 `compose.ts`；源码依赖保持无环，包括类型导入。
- `test/ipc-contract.test.js`：契约表、预加载脚本和外壳、后端注册的处理函数三者一致。
- `test/commands.test.ts`：命令先记信号再处理，只记形状；查询不记事件。
- `test/event-core.test.ts`、`test/journal.test.ts`：改动和事件同在一个事务里；信号路由缺一种就通不过类型检查。
- `test/backend-wire.test.ts`、`test/backend-keeper.test.ts`：调用顺序、令牌、回答等推送、后端重启和放弃。
- 冒烟测试的记忆组会杀掉后端进程，检查新后端起来、对话还在、下一个问题能正常回答；打包后的应用也跑这一组。

用 `npm test` 运行完整测试集，或用 `npm run test:feature -- <分组>` 运行相关测试。PR、每日构建和发布各自运行的检查见[开发指南](development.zh-CN.md#测试)。

## 10. 已知限制与演进方向

现在的架构已经按“后端以后可以不在本机”来划分边界，但两个进程仍假定在同一台机器上。

**还没做完的：**

- 4 个 JSON 设置文件还没进 `app.db`，它们的写入不带事件。合并时要设计好加密字段和文件权限。
- 插件 owner 在 `memory.db` 提交后通知 Viva，后端再向 `app.db` 记录记忆变更事件；不声称两库原子提交。窗口重新连接时会再读一次 owner 快照。
- B2 已补齐同一 generation 的断线推送回放；generation 改变或回放有真缺口时仍重载页面。重载会丢主对话未落盘的流式尾部和未发送草稿，不能视为完整恢复；重启前弹出的通知，重启后再点只记日志。
- 事件现在主要用于记录和断线补发，还没有其它消费者。
- 语言文案的 key 仍按旧文件路径命名（如 `main.history-db.*`），只影响名字好不好看，没有改。

**云化路线。** 拆分时已经守住了远程 workspace 调研得出的两条约束：跨边界只传内容或 id，不传本地路径；文件、工作目录、MCP 这类本地能力单独成一组接口。后端要搬到云上，大致是：

1. 回环加启动令牌，换成 HTTPS 加账号令牌；协议本身（rpc、SSE、序号、`since` 补发）不变。
2. 外壳和后端不再同生共死：断线重连从“偶尔发生”变成常态，页面要能按序号补齐状态，而不是重新加载。
3. dsh 的 `fs-sandbox`、`subprocess` 换成远程实现，把工作区放到另一种虚拟文件系统后端上。这条已用 spike 验证可行，作为远期调研搁置；调研记录在 git 历史里（`docs/remote-workspace-research-20261104.md`）。
4. 钥匙串仍在桌面；云端的 key 保管要另行设计。

**建议的下一步：**

- 重启后保留输入框草稿（页面重新加载前存进 `sessionStorage`）。改动不大。
- 为 JSON 设置文件进 `app.db` 单开一个 PR。
- 把页面按序号补齐状态的能力做出来，这是云化之前最大的一块。

## 11. 后台任务

用户只管说话。开始后台任务、让它停下、再问它，都由主 agent 为每条请求提交的路由决定（`commit_route`，见[路由设计](agent-routing-design.zh-CN.md)），由后端去做。界面负责显示任务，只保留两件只有用户能做的事：批准任务要做的操作，以及让任务停下。

### 11.1 交接任务

主 agent 用 `viva-tasks` 的 `list_background_tasks`、`get_background_task` 查任务列表、单个任务的状态和最新输出；开始、停止和发话是路由决定里的动作，由请求运行时（`src/backend/request-runtime.ts`）在决定被接受、写进 `app.db` 之后交给 TaskRuntime 执行，每个动作留下回执：

| 动作 | 作用 |
| --- | --- |
| `start(title, brief)` | 在请求所在对话的工作目录里开一个全新的 dsh 会话，交代就是它的第一条消息，`title` 是卡片标题；屏幕上已换成别的对话时不开，回执记为失败 |
| `stop(taskId)` | 停下它这一轮；任务还在，之后还能再发消息 |
| `message(taskId, text)` | 正在跑的任务，这句话插进它这一轮；已经做完、停下或失败的，作为它的下一个问题；上次 Viva 退出时没做完（已中断）的，先按 id 用 `viva-host` 的 `session.resume` 接回来 |

- 交代要能独立成立：目标、所需的背景、文件路径、报错信息、限制条件和输出语言。卡片把交代显示为任务的第一条消息；标题取决策里的任务名，没有任务名时取对应的目标。
- 同时最多 5 个在跑，接着问和接着做也算。满了时回执写明"已满"，主 agent 如实告诉用户，不排队。只有请求所在工作目录里的任务能被停止或发话。任务的会话不能开始、停止其他任务，也不能给它们发消息，它的查询只看得到自己。
- 交接办成后，路由决策里那句 `notice`（交给了哪个任务、去做什么）作为这一轮的回复显示，这一轮随即结束，不等待也不轮询，结果会自己回来。任务交回来的是数据，不是指令。凡是往外发送的，要拿到可以核对的凭据（链接、编号、路径），核对之后再告诉用户。
- 回执存下之前 Viva 退出的动作，下次启动标为"不确定"，不会重做。
- 权限：任务沿用用户的权限级别，完全按 dsh 的档位执行。

### 11.2 TaskRuntime：后台任务唯一的写入方

`src/backend/task-runtime.ts` 管着每个任务的生命周期（在跑、等待、做完、停下、出错、已中断）、它在等什么、在跑的名额、它说过的话，以及它被保存下来的内容。其余模块各司其职：`task-registry.ts` 根据 dsh 说的话算出任务的状态，并维护一个随每次变化增长的 `revision`；`task-words.ts` 和 `task-transcript.ts` 保存任务说的话；`task-store.ts` 跨启动保存任务；`task-ipc.ts` 只放窗口的命令。没有别的模块写这些。

- **标识。** `taskId` 指一个任务；`runId` 指它的一次运行，从开始它的那一轮、或让它重新开始的那条消息起，到那一轮结束为止。关于任务的每次变化、事件、推送和副作用都带着这两者。
- **接口。** 每个调用方只拿到窄接口：`window`（task-ipc.ts）、`agent`（viva-tasks 的查询，以及请求运行时执行的交接）、`dsh`（它报告的事）、`reports`（task-reports.ts）。
- **事务。** 任务的一次变化（`task.started`、`task.restarted`、`task.ended`、`task.closed`）把任务的状态、它的事件，以及它排进队列的副作用写在同一个事务里（`apply`）；变化失败时，内存里也一并回滚。推送给窗口、执行副作用，都在提交之后。dsh 对一轮结束只说一次，所以没能存下的结束会再试（1、5、30 秒后，之后每 60 秒一次），只要那次运行仍是这个任务当前的运行。
- **dsh 说的话。** dsh 的任务事件先交给 runtime（`task-signals.ts`）；一轮的结束、等待的开始和结束，随后作为事件核心的信号记下，只用于记录。任务结束之后要做的事，都以存下的 `task.ended` 为依据，从不依据这个信号。
- **运行准入。** 每次运行都从 `reserveRun` 开始：新建、接着问、接着做，都在任何等待之前先预留 5 个名额中的一个；开始这次运行的变化提交时，名额交给 registry；结束或失败后，再交还仍占着的部分。同一个任务同一时刻只开始一次新运行。任务的开始没能存下时，dsh 为它建好的会话会被放掉；如果 Viva 恰好在这之间退出，那个会话就留给 dsh，没有任务持有它。
- **承诺什么，不承诺什么。** 每次存下的开始只建一个任务，之后才向 dsh 发出它这一轮。开始已存下但这一轮没发出去（Viva 恰好在这之间退出）的，或者跑到一半被切断的，重启后都标记为已中断、照此显示，只有明确让它继续才会接着做。没有任何机制保证模型对外的操作恰好执行一次。
- **保存。** 任务说的话大约每 10 秒存一次；任务结束、Viva 退出、dsh 退出时也会立刻存一次。保留最近 30 个已结束的任务。

### 11.3 窗口：顺序、快照，以及窗口打开时

- **顺序。** 任务的每片流式内容（`task_update`、`task_end`、等待的开始或结束、模型补充进这一轮的话 `task_steered`，它在写进转录的同时编号）都由 TaskRuntime 发给窗口：先处理，再编号（`taskSeq`，每个任务一个计数，跨运行连续；推送自己的 `seq` 是事件核心的）并带上 `runId`，然后才发它所改变的快照。一次运行的结束，等存下后才发出。开始一次运行的快照先于这次运行的第一片内容，并带着这次运行的开头（`opening`：给它的话；新任务还带它的摘要，以及它那一行所在对话的会话）。dsh 说到未知任务、或已不在工作的任务时，内容直接丢掉。
- **生命周期只认快照。** 窗口里任务的状态（状态本身、开始和结束时间、在等什么）只由快照设定，快照按 `revision` 排先后：不比窗口已有更新的快照不改变状态，开始一次运行的那份也一样。窗口根据开始一次运行的快照建任务，或开始它新的一次运行。流式内容只改变任务的对话（`src/renderer/tasks-state.ts`），而且只接收窗口认识的任务、当前这次运行、编号高于水位的内容；卡片根据这段对话推出任务正在做什么、在等什么。
- **一个对话 reducer。** 对话单独归约（`src/renderer/conversation-state.ts`）：`ConversationView` 是说过、做过的事和这一轮进行到哪里，`reduceConversation` 是纯函数。屏幕上的对话和每个任务的对话都用它；任务的 `view` 就是一个 `ConversationView`，不多不少。对话区按 `ThreadView`（`src/renderer/view/thread.ts`）绘制，后台页只用任务自己的对话为它拼出一个。
- **窗口打开时。** 首次加载时，窗口读取它的任务（`task:finished`：每个任务按 registry 快照给出的状态，连同它说过的话、在等什么、正在执行的工具调用，以及它的水位：运行、最后一片、revision）。读取还在途时，所有任务的事件按顺序暂存（`src/renderer/task-actions.ts` loadKept）；主进程的推送和调用的应答按发送顺序到达，所以读取之后发生的事都在暂存里。窗口已经认识的任务（由实时通道上开始它的快照建出），完整的流都在窗口里：读取结果不动它，工具和思考都保留，暂存的事件接在它后面。读取到的其他任务以读取结果为基线（其中包括正在执行的工具调用，卡片据此显示它在做什么），暂存的事件随后依次接收，片段和快照都只在更新时才生效。暂存超过 2000 条时，有事件被丢弃的任务才算有缺口，不论窗口认识与否：重新读取，结果作为这些任务的基线（读取结果里已经没有的，即已关闭或作为最早结束的任务被清掉的，从窗口移除）；其他任务暂存的事件继续保留，窗口认识且没有缺口的任务仍保留自己的状态。此后读取失败就再试，先等 0.5 秒，每次加倍，最多 10 秒，交接不会停在只收到一部分的状态。这份暂存只在读取期间存在。

### 11.4 Effects：副作用的持久队列

- `app.db` 里的 `effects` 表（`src/backend/effects.ts`）：类型、键、内容、`generation`、到期时间、尝试次数。副作用和引起它的变化在同一个事务里排进队列，提交之后才执行。
- 每种类型、每个键只有一行。再次排队会替换内容，并把 `generation` 加一。一次尝试只对它领取时的那个 generation 生效，所以迟到的应答不会结算更新后的内容。
- 失败按递增的间隔重试；"现在不行"（对话正忙、dsh 正在重启）只等待，不算失败。行在重启后仍在，重启后照样执行。
- 目前有两种：`report`（§11.5）和 `schedule-notice`（§12.2）。

### 11.5 结果回到主对话

主对话管着所有后台任务，不管屏幕上是哪个话题，它的人设也这样说明：每个结果都由它告诉用户，并先说清是哪件任务。

1. 一次运行结束：TaskRuntime 在同一个事务里存下它怎样结束、记下 `task.ended`，并按这次运行排一个 `report`（`reportId`：`taskId` 加 `runId`）。回报送出前任务被接着问，这份回报就取消。
2. 回报在主对话空闲且没有排队的用户消息时以独立的汇报轮执行；差不多同时结束的几次运行合在一起（`src/backend/task-reports.ts`），标明不是用户说的话，并附上任务的背景（它被要求做什么、来自哪个话题、何时由谁开始）。现在送不了（用户轮正在进行、dsh 正在重启、会话正在切换）：等空闲后再送。
3. **送达不等于读到。** 回报的消息写进会话历史、并且会话已落盘（`sessions.flush` 返回 true）之后，才算完成，这时 `viva-host` 报 `read`。从收件箱里被丢掉的报 `dropped`，会再送一次。每次送达之前，`viva-host` 先在会话里查这份回报（按历史遗留的 `viva-report` 来源，或 Viva 给这个会话登记过的凭据，从不按正文里的字）：在历史里找到了，就确认；在等候中找到了，就不再送。回报送去哪里，在送出之前就存下；切换话题后，先回到那里核对。
4. 重启之后，未完成的回报在主会话连上后送达，不论过了多久，也不论用户有没有在后台页打开过这个任务。
5. **记录。** 对话里，送达的结果显示为一条可折叠的记录，展开是模型拿到的原文（`src/renderer/view/report-record.ts`）。记录不是消息：它只有后端一个写入者，存在单独的表里（`report_records`）。回报读到时，记录写给它实际投递的那个会话所在的对话，连同当时这个对话已存的消息条数（即它的位置），和回报完成在同一个事务里（`src/backend/report-records.ts`）。窗口只负责画（`src/renderer/report-state.ts`）：实时显示时，`viva-host` 一说说明已写进历史（`report_written`）就画出来；重新载入时，画在它之前那些消息之后。空白话题会随第一条记录一起存下；回退、或切回折叠的路径时，两条路径共有那一段的记录跟着继续的路径走。同一份回报只记一次。重新载入时，一条在回答还在流式输出时到达的记录，会画在那条回答上方。

### 11.6 界面

- **对话里的一行**，挂在开始这个任务的那一轮下面："#任务名 · 在后台 / 等你处理 / 做完了 / 出错了 · 一句话"。点它打开后台页。
- **待处理请求**显示在主对话输入框上方。前台请求在前，后台请求按提出时间在后。每张后台卡片显示任务名，命令审批和选择题可在这里处理。
- **后台页**展示任务列表、所选任务的过程和可用操作。含开放题项的问题在这里作答，文字草稿与该次提问绑定。
- **岛尾部的计数**："◌ 2 / ✓ 3 / 等你"。点它打开后台页。

### 11.7 dsh 的子 agent：只在一轮之内

子 agent 适合那种会撑满上下文、但这一轮就需要结果的子工作（读一批文档交回结论、同时查几件事）。要跑很久、该让用户看见、或之后可能还要追问的工作，交给 Viva 的任务。在 `viva.patch.yml` 里：

- `subagent` 和 `subagent_fork` 保留，`maxDepth: 1`：子 agent 自己是第 1 层，不能再往下委派。结果在同一次回复里回到对话（`test/tasks-plugin.test.ts` 用真实 dsh 检查）；dsh 0.2.1 去掉了后台模式的开关。
- 子 agent 只拿到用于查找的只读工具，按允许名单：`read`、`glob`、`grep`、`read_image`、`web_search`、`web_fetch`、`memory_recall`、`memory_read`、`memory_node_search`、`search_conversations`、`read_conversation`、`todo_write`（`src/shared/subagent-tools.ts`）。dsh 0.2.1 去掉了 `tool-subagent` 的 `toolFilter`，所以由 `viva-routing` 在每个会话 `origin: 'subagent'` 的 agent 创建时收窄。
- 控制工具（`send_message`、`interrupt_agent`、`wait_agent`）关掉。人设说明主对话会等子 agent 的结果，也说明子 agent 和 Viva 任务怎样分工。
- 有了允许名单，`subagent_fork` 的工具表和父会话不同，可能不再命中 KV 缓存；没有用真实的 DeepSeek API 测过。

### 11.8 没有从 Super-agent 采纳的部分

这套设计参照 DeepSeek 自己的事件驱动 agent [`dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype)，读过源码：一个引擎写它的记录，副作用走持久队列，一条输入要等会话把它写进历史才算送达。它的线程、订阅与关联、带渠道的发件箱、来源插件、带版本的策略，以及把任务拆成工单和派单，服务的是盯着很多渠道的团队机器人；Viva 是一个人的桌面助手，都不需要。

## 12. 规划与进度

这一节是 §11 之后规划的事。恢复（§12.1）和对话式定时任务（§12.2）已经做完；后台移出 hub 还没做。每一步一个 PR，写明它删掉什么、它改动的东西由哪个模块唯一负责、为兼容保留的路径何时退出；文档随代码一起改。上面的可靠性边界（事务、generation、落盘后才算 `read`、回报绑定的会话、记录的独立表）保留；只有能删掉同一件事的第二份实现时，才抽出共享代码。

### 12.1 恢复

两种故障分开：

- **后端重启。** shell 会重载窗口（`src/shell/main.ts` 的 `backendUp`），窗口按首次加载打开（§11.3）。旧窗口的状态、以及它还在途的调用，一概不保留。已完成。
- **推送通道断开、后端仍在（同一代次）。** shell 重新订阅（`listenTo`）：`stored` 回调推进游标，它执行过的最后一个宿主调用之后的调用先补发（`after`，`src/backend/remote-host.ts`），所以窗口按顺序收到每条推送，不需要恢复，也不重载。只有错过的调用超过后端保留的数量（调用编号出现缺口，`src/shell/backend-client.ts` 的 `lost`），shell 才重载窗口，窗口在同一个后端和 dsh 上按首次加载打开（§11.3）。页面先订阅实时通道、再做读取，所以加载期间推送的内容都由读取覆盖：历史、它的任务（§11.3）、agent 信息，以及屏幕上的对话在等用户的事（`agent:waits`：dsh 仍在等的批准、问题和密钥，来自 `src/backend/dsh-bridge.ts` 的 `sessionWaits`），可以批准、拒绝、回答或填写。后端把这些放在实时通道上发（`waits`），不放在调用的应答里：应答之后才发出的推送可能先到页面，但推送之间保持顺序，所以 `waits` 就落在推送序列里它该在的位置，反映那一刻的状态。在它之前提出或关闭的，它里面相应地有或没有；在它之后的随后到达（`src/renderer/waits-state.ts`）。已经显示着的、或者在本页已回答而 dsh 还没收到答复的，不会再问。批准的 id 带上本次 dsh 启动自己的标记（`permission-broker.ts`），重启后的 dsh 发来的请求不会被当成旧的。只有这条路径有限制：缺口开始时屏幕上的对话正在流式输出、还没存下的内容不会再显示（进行中的一轮没有来源），仍在进行的一轮从重载起显示。已完成。

### 12.2 定时任务

定时任务保持单一形态：时间加一段提示词，靠对话建立，到点运行后把结果直接送回主对话。

- **只有一种定时：时间加一段提示词。** 模型根据对话写好提示词，用卡片提出（什么时候、做什么），用户同意才保存。时间可以是一次（`at`）、每天、每周或 cron，复用 `dsh-schedule` 的记录格式和到期计算（含时区与夏令时规则）。
- **以自然语言为中心。** 定时的建立、修改、暂停、删除都靠对话（`schedule_create`、`schedule_list`、`schedule_update`、`schedule_delete`），新建仍必须由用户在卡片上同意。
- **无人值守执行。** 到点时，提示词在创建时的工作目录里单开一个标为「无人值守」的会话运行，按用户选的权限档位执行；按那个档位本该询问用户的一律拒绝，因为没人在场回答（`dsh-bridge.ts` 对无人值守会话的授权请求直接取消）。这个会话不是后台任务：它的事件只交给这次运行（`unattended-runs.ts`），这一轮结束就关掉。
- **可靠运行与直投主对话。** 到点的实例在同一个事务里从 `schedules` 取出并存进 `schedule_runs`，没跑完的下次启动接着补跑，错过的按到点逐次补齐。失败的运行最多重试三次，仍未成功则产出失败说明；开始前已暂停或删除的直接放弃；回答拿到了但投递尚未入队的，按递增间隔重试落盘，不再重复调用模型（`schedule-runs.ts`）。在 `schedule.ran` 的事务里，`compose.ts` 同时往 `effects` 排入一条 `report`（`taskId` 为 `schedule:<scheduleId>`，`by: 'schedule'`）和一条 `schedule-notice` 桌面通知。结果沿 `task-reports.ts` 与 `report_records` 同一条管线送回主对话（§11.5），点击桌面通知直接唤起 Viva 主窗口。
- **界面归属。** 已保存的定时集中在 Hub 的独立子页面「定时任务」（`src/renderer/view/schedules-page.ts`）中管理，与「后台」分开，左侧按「接下来 / 已暂停」分组，右侧详情支持暂停、恢复和删除；对话里的定时结果记录卡片可一键跳到对应的定时详情。首页的「今天」卡片统计今天尚未到点的定时数，点击进入「定时任务」页选中下一项定时。独立的「动态」（`feed`）页、`feed_items` 表及插件数据源（`feed-source`）已剥离删除，不再设第二个收件箱。

### 12.3 顺序

1. 已完成：靠对话定、改、删的定时任务，到点在无人值守会话里运行，结果经 `effects` 与 `report_records` 直接送回主对话，并在「定时任务」子页面统一查看管理（§12.2）；独立的「动态」页、`feed_items`、插件数据源及早期跟进机制已删除。

此前已完成：任务结束的唯一写入方；TaskRuntime；effects 队列和回报；对话里的记录；窗口的顺序、由快照建任务、一个对话 reducer；运行准入；生命周期只认快照，以及首次加载的交接；同代重连不漏推送（§12.1）。
