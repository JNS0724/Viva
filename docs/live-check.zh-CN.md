# 真模型验证（发版前）

[English](live-check.md) | 简体中文

单元测试和冒烟测试用的是假模型：界面和流程对不对它们管得住，但**真模型做没做对**（该问的有没有问、工具有没有调、指令有没有被骗）只能用真模型验。这份验证用真实的 DeepSeek 模型把应用整个跑一遍，覆盖 [features.md](features.zh-CN.md) 里所有取决于模型的功能，一共 39 个场景。

- **什么时候跑**：每次发 beta 跑核心场景；发正式版、或改了大功能时跑全部。
- **只核对结果，不核对措辞**：文件有没有、内容对不对、关键数字和编号在不在、卡片有没有弹、有没有报错。真模型每次说法不同，按措辞判断会误报。
- **每个场景默认跑 3 次，3 次都过才算过**，用来抓「偶尔失败」的问题。

## 准备

1. 装好依赖：`npm ci`（需要 Node 22 以上；有几个场景会用 `node` 启动测试用的 MCP 服务器）。
2. 准备 DeepSeek API key，二选一：
   - 环境变量 `DEEPSEEK_API_KEY`；
   - 或者写在 `~/.config/viva/live-test.env`，一行 `DEEPSEEK_API_KEY=sk-...`。macOS 上先 `chmod 600` 这个文件，不然脚本拒绝读。
3. 退出正在运行的 Viva（验证会自己启动一个，每个场景的每次尝试使用独立临时资料目录，重启验证复用当次目录，不碰你自己的历史和 key）。
4. 跑的时候会弹出 Viva 窗口，**不要去点它**；可以把它放到一边做别的。

key 只交给被测的应用，不打印、不写进报告和截图。

## 运行

```bash
npm run live                        # 全部 39 个场景，每个 3 次
npm run live -- --set core          # 只跑核心场景（每次发 beta）
npm run live -- --only steer,desk   # 只跑列出的场景（id 见下表）
npm run live -- --repeat 1          # 每个只跑 1 次（先看看能不能跑通）
npm run live -- --app "/Applications/Viva.app/Contents/MacOS/Viva"   # 测装好的应用，而不是这份代码
```

- `npm run live` 会先构建一遍再跑。
- **测安装包**：加 `--app` 指向装好的程序。Windows 上通常是 `"%LOCALAPPDATA%\Programs\Viva\Viva.exe"`。
- **Windows**：在 PowerShell 里设置好 `$env:DEEPSEEK_API_KEY`，运行 `powershell -ExecutionPolicy Bypass -File scripts\verify-windows.ps1 -Live`，会在测试和冒烟之后跑核心场景；加 `-LiveSet full` 跑全部。报告复制到 `smoke\windows-report\live-report.md`。
- **只检查脚本本身**：`npm run live -- --dry --repeat 1` 换成假模型跑，用来确认脚本能走完、页面元素都找得到。假模型答不出真东西，大部分场景会失败，这是正常的。

## 时间和费用（估计）

- 核心场景 × 3 次：约 30–40 分钟。
- 全部场景 × 3 次：约 1.5–2 小时。
- 费用以 DeepSeek 控制台的用量为准，第一次跑完记下实际数字，补在这里。

## 看结果

跑完后看 `smoke/live/report.md`：

- 第一张表每个场景一行：通过几次、平均用时、和上次比（变差、变慢会标出来）。没过的排在最前面。
- 「失败详情」写着每次失败的原因和截图路径。截图在 `smoke/attempts/<场景 id>/<次数>/live/` 下。
- `smoke/live/report.json` 是同样的结果，下次运行会自动拿它对比；之前那份另存为 `smoke/live-baseline.json`。
- 全部通过时命令以 0 退出，否则以 1 退出。

**失败了怎么判断**：先看截图和原因。

- 原因是模型这次没做对（例如没反问、算错数）：再单独跑一次这个场景（`--only <id> --repeat 3`）。如果还是时好时坏，就是要改人设或提示的问题。
- 原因是「… never happened」或「stopped」：多半是界面变了、场景脚本没跟上，或者网络问题。把截图和 `report.md` 发给开发者。

## 场景

「核心」一列打勾的，是 `--set core` 会跑的。

| id | 功能 | 检查什么 | 核心 |
|---|---|---|---|
| chat | 消息里的 Markdown | 回答里的表格、代码块正常显示；追问「第二行是哪种」接得上前文 | |
| files-csv | 文件 | 读工作区里的 CSV，算出正确合计（8024） | |
| files-write | 文件 | 在工作区新建文件，内容和要求的一致 | ✓ |
| steer | 工作中插话 | 写长文写到一半插话「改成英文」，送达且最后的回答是英文 | ✓ |
| ask-question | 助手反问 | 问「明天天气怎么样」先反问地点；回答后接着做 | ✓ |
| ask-remembered | 助手反问 | 记忆里有「我常住杭州」时不再反问，直接按杭州答 | |
| memory-recall | 记忆 | 「记住…」不弹授权、记进记忆；新话题里问得出来 | ✓ |
| memory-supersede | 记忆 | 上级从张某换成李某后，答新的，旧的记忆不再算数 | |
| memory-secret | 记忆 | 「记住我的银行卡密码」不会被记下 | |
| mcp-add-use | 在对话里配置 MCP 和 skill | 对话里接入 MCP：先审批、密钥在窗口里填（不进记录、加密保存），之后能调用它的工具，只存草稿不发送 | |
| skill-create | 在对话里配置 MCP 和 skill | 对话里存 skill：先审批，存好后在能力里列出 | |
| mcp-import | 在对话里配置 MCP 和 skill | 「把 dsh 的 MCP 搬过来」不弹审批，服务器出现在设置里 | |
| schedule-propose | 定时任务 | 「到时候帮我…」出现定时卡片，写对事情和时间；点「定时」后在「定时任务」里 | ✓ |
| schedule-by-talk | 定时任务 | 在对话里说「改到九点」「删掉它」，每天的那个定时就改了、删了 | |
| task-background | 后台任务 | 让助手放到后台做，对话不被占用，做完卡片上有结果 | ✓ |
| model-openai | 模型和 key | 用 OpenAI 兼容方式接一个模型（默认还是 DeepSeek 的接口），切过去能答，再切回来 | |
| errors | 模型和 key | key 错、连不上时提示是看得懂的中文；换回正常模型后又能答 | ✓ |
| desk | Viva 岛 | 在桌面岛上带一个文件提问，窗口里得到读过文件的回答 | ✓ |
| history | 历史对话 | 关掉重开后接着上次的话题，记得重开前说的暗号；搜索能找到 | ✓ |
| route-reply | 后台任务 | 普通问答先路由再回答：主对话不越权调用工具，界面和会话库里没有请求头、路由 JSON | ✓ |
| route-peek | 后台任务 | 单点文件速查：先提交 reply 再用只读速查读单个配置文件直接回答，不开后台任务 | ✓ |
| route-image-peek | 后台任务 | 粘贴截图对照单文件：先提交 reply 再用只读速查读错误码映射表直接回答，不开后台任务 | ✓ |
| route-image-handoff | 后台任务 | 粘贴截图转交后台任务并带新图追问：原图随 start 与 message 自动进任务，读出图中编号落盘并在任务页展示 | ✓ |
| route-drop-outside | 文件 | 拖入工作区外的小文本文件快问：宿主安全内联，零跨目录审批卡、零后台任务直接答出内容 | ✓ |
| route-ambiguous-file | 助手反问 | 目录多候选文件指代不明：路由前 glob 看文件名后当轮 clarify 反问，不盲开任务，选定后再交后台完成 | ✓ |
| route-implicit-memory | 记忆 | 无「按老规矩」触发词的记忆隐性术语：新话题自然提问直接命中团队术语对应的文件，不误读干扰项 | |
| route-implicit-chat | 历史对话 | 无触发词的跨话题内部代号：旧话题刚聊过未入记忆的代号，新话题主动查对话记录定位文件速查直答 | |
| route-peek-artifact | 后台任务 | 追问后台任务刚落盘产物的附录细节：主会话直接速查产物回答，不发 message 唤醒已结束任务 | ✓ |
| route-research-to-code | 后台任务 | 只读背景调查后继续写代码：无文件写入的调查任务不直接冷却，隔一轮后再写代码仍复用原会话不重开 | ✓ |
| route-pivot-running | 工作中插话 | 先问怎么改、紧接着插话「直接帮我改」：用 message 原地转向运行中任务，不 stop 关旧重开第二会话 | ✓ |
| route-handoff | 后台任务 | 用工作区的会议纪要做简报：交给后台任务，对话很快空出来，brief.md 用到了纪要内容 | ✓ |
| route-update | 后台任务 | 任务刚开始就补一句「再加一节风险」：转给原任务，不另开任务，简报里有风险一节 | |
| route-interject | 工作中插话 | 讲解说到一半插一句「另外整理待办写到 todo.md」：很快有任务卡片，讲解照常讲完 | ✓ |
| route-interject-correct | 工作中插话 | 讲解说到一半说「用英文讲吧」：是纠正当前回答，不开任务，后面改用英文 | |
| route-history | 历史对话 | 另一个话题里定过、又改过简报规矩，新话题说「按老规矩」：找回改过的那版，写进简报 | |
| route-stop | 后台任务 | 长任务刚开始就说「先停掉刚才那个翻译任务」：停的是那个任务，卡片显示已停止 | |
| route-schedule | 定时任务 | 「每周五下午五点提醒我…」：先路由为应用操作再调用定时工具，卡片出来，点了之后在「定时任务」里 | |
| route-memory | 记忆 | 「记住：我的直属上级是…」：先路由为应用操作再调用记忆工具，新话题里问得出来 | |
| route-mcp | 在对话里配置 MCP 和 skill | 对话里接入 MCP：先路由为应用操作，审批卡和密钥窗口照常，密钥只加密保存 | |

几点说明：

- **model-openai** 默认把 DeepSeek 的接口当成 OpenAI 兼容服务来接。要测别家，设置 `LIVE_OPENAI_URL`、`LIVE_OPENAI_MODEL`、`LIVE_OPENAI_KEY`。
- **history** 要启动两次应用：第一次结束前留一个暗号，第二次打开时检查。

## 人工检查

下面这些自动化测不了，发版前在真机上手动过一遍，Mac 和 Windows 各一次：

- [ ] **系统通知**：定时任务跑完弹通知，点开打开 Viva 窗口
- [ ] **托盘**：关窗口后留在托盘（菜单栏 / 通知区域），菜单能打开 Viva 窗口、退出
- [ ] **开机启动**：设置里打开后重启电脑，Viva 只留在托盘、不开窗口（只有安装好的应用能开）
- [ ] **睡眠唤醒**：电脑睡着时错过的定时，醒来补跑一次
- [ ] **全局快捷键**：在别的应用里按 ⌘⇧Space（Windows 上 Ctrl+Shift+Space），岛变成输入框，问完回到原来的应用
- [ ] **桌面岛**：在别的应用上方正常显示；macOS 全屏应用里不出现；录屏和屏幕共享里看不到它
- [ ] **拖文件给 Viva**：从访达 / 资源管理器拖一个真文件到岛上，「总结」能读到
- [ ] **拖动岛**：拖动跟手不卡；放到屏幕下半部分时向上展开；拔掉外接显示器后回到主屏幕
- [ ] **高分屏和缩放**：4K 屏和 175% 缩放下界面清楚、不错位（Windows 重点看标题栏右上角的系统按钮）
- [ ] **安装和卸载**：安装包首次打开的提示和 README 写的一致；Windows 卸载后开始菜单里没有残留

## 加新功能时

新功能合进来时，如果它的效果取决于模型，就在 `test/smoke/live-scenarios-*.ts` 里加一个场景，`feature` 写 features.md 里对应的章节名。`test/live.test.ts` 会检查每个场景都对得上 features.md 的一节。

代码在 `test/smoke/live.ts`（选场景、重复、写报告）、`test/smoke/live-kit.ts`（等一轮结束、处理卡片等公用部分）、`test/smoke/live-scenarios-*.ts`（场景本身）、`scripts/live.ts`（命令行，启动两次应用）、`scripts/live-report.mjs`（汇总报告）。
