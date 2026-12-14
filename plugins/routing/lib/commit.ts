/**
 * The commit_route tool as the model sees it: what it is for and its parameters (docs/agent-routing-design.md §7.1).
 * What is accepted is the host's to decide (src/shared/request-routing/protocol.ts parsePlan). The wording was chosen
 * by replaying the main agent's real request on the live model (docs/agent-routing-design.md §15).
 */
import { APP_OPERATIONS, DISPOSITIONS, TRIAGE_STAGES } from '../../../src/shared/request-routing/protocol.ts'

export const COMMIT_DESCRIPTION = [
  '处理当前请求的唯一出口：每个【请求 ID】提交一次。列全本句独立目标，每个动作单独成对象（不混写不同动作字段）：',
  '- answer → reply（scope）：短问答、单点速查或只读设置查询。已有文件名或路径就直接提交；只有业务称呼时先用 search_conversations 或 memory_recall 核实约定',
  '- needs_input → clarify（question）：缺少决定结果的用户信息、执行目标不唯一时，先向用户提问，确认后再委派',
  '- delegate → start（title、brief）：执行条件齐备时新建后台任务（不同功能或独立新需求一律新建，即便修改同一文件）',
  '- update_task → message（taskId、text）：延续同一功能/问题的已有任务（如调研后接着实现、补充返工）或对运行中任务实时转向（如从分析改为直接修改，无需先 stop 重开；支持 8 位短 ID）',
  '- stop_task → stop（taskId）：停止不再需要的运行中或等待中任务',
  '- triage_task → triage（taskId、stage、quote）：仅当用户本轮明确表示冷却（cooling）或关闭归档（archived）时使用，quote 须逐字摘录本轮用户原话；目标仍在运行/等待须同轮含 stop',
  '- app_operation → app_action（operation）：变更应用设置、应用内置维护（如清理空闲工作树）或代交任务明确回答（下一步调用同名工具；*_list 只读查询不填此项）',
  '查历史、记忆、任务状态或只读设置只是准备步骤，不算 goals。涉及任务动作时在 notice 写一句告知用户的话。',
  '',
  '示例：「整理今天的国际大事，顺便讲讲 G20 是什么」',
  '{"requestId":"r-…","notice":"已经交给后台整理今天的国际大事，做完告诉你","goals":[{"goal":"整理今天的国际大事","disposition":"delegate"},{"goal":"解释 G20 是什么","disposition":"answer"}],"actions":[{"kind":"start","title":"整理今日国际大事","brief":"目标：联网检索并整理今天的国际大事，按主题分点汇总并附来源。"},{"kind":"reply","scope":"解释 G20 是什么"}]}',
].join('\n')

/** The longest notice shown for a handover. */
export const MAX_NOTICE_CHARS = 300

const text = (description: string) => ({ type: 'string' as const, description })

/*
 * dsh checks a call against these parameters before the plugin sees it, and refuses a field not declared or a
 * required one missing: each would cost the model the whole plan, brief and all, written again. So only requestId and
 * actions are required and no object is closed; the host reads what it needs, drops the rest, and lists goals left
 * out from the actions (parsePlan).
 */

export const COMMIT_PARAMETERS = {
  requestId: { type: 'string' as const, required: true as const, description: '要处理的【请求 ID】' },
  notice: text('涉及任务动作时直接显示给用户的一句话（不写请求 ID）'),
  goals: { type: 'array' as const, description: '本句独立目标列表', items: { type: 'object' as const, additionalProperties: true, properties: {
    goal: text('单项目标简述'),
    disposition: { type: 'string' as const, enum: [...DISPOSITIONS], description: '目标去向' },
  } } },
  actions: { type: 'array' as const, required: true as const, description: '与 goals 对应的动作列表', items: { type: 'object' as const, additionalProperties: true, properties: {
    kind: { type: 'string' as const, enum: ['reply', 'start', 'message', 'stop', 'triage', 'clarify', 'app_action'], description: '动作类型' },
    scope: text('reply：回答范围'),
    title: text('start：简短任务卡片标题'),
    brief: text('start：自成一体的任务说明（目标、约定及来源、文件路径、必要对话摘录、输出要求；本轮粘贴图片自动附带）'),
    taskId: text('message / stop / triage：任务 8 位短 ID 或完整 ID'),
    text: text('message：发给该任务的下一步要求、补充或实时转向说明（追问已结束任务时本轮粘贴图片自动附带）'),
    stage: { type: 'string' as const, enum: [...TRIAGE_STAGES], description: 'triage：cooling 或 archived' },
    quote: text('triage：逐字摘录本轮用户原话依据'),
    question: text('clarify：向用户确认的问题'),
    operation: { type: 'string' as const, enum: [...APP_OPERATIONS], description: 'app_action：要调用的应用工具' },
  } } },
}
