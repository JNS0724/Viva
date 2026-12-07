import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DSH_TIMEOUT_MS, eventually, replies, startHarness as setup } from './fixtures/dsh-harness.ts'
import { formatQuotedReply } from '../src/shared/message-quote.ts'

/**
 * The fork plugin (prototype) inside the real dsh: going back to an earlier point of the conversation, and on
 * in another working directory, with the questions plugin still working in the new session.
 */

/**
 * The model's request answering `prompt`: its last message is the user's, with those words. (The memory plugin's
 * background pass also calls the model after a turn, with the whole log; that is not what the agent sees.)
 */
type ModelRequest = { messages?: Array<{ role: string, content: unknown }> }

function requestFor(llm: { requests: object[] }, prompt: string) {
  const answering = (llm.requests as ModelRequest[]).filter((request) => {
    const last = request.messages?.at(-1)
    return last?.role === 'user' && JSON.stringify(last.content).includes(prompt)
  })
  assert.ok(answering.length > 0, `the model was asked about ${prompt}`)
  return JSON.stringify(answering.at(-1))
}

test('going back before a message leaves it and what followed out of what the model sees next', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const { llm, bridge } = await setup(t)
  const agent = bridge()
  const first = await agent.start()
  await agent.prompt('第一句：我在做季度报表')
  await agent.prompt('第二句：顺便聊聊午饭吃什么')

  const forked = await agent.fork({ before: 1 })
  assert.equal(forked.ok, true, JSON.stringify(forked))
  assert.equal(forked.info.resumed, true, 'the new session was resumed over ACP, not opened empty')
  assert.notEqual(forked.info.sessionId, first.sessionId)

  await agent.prompt('第三句：回到报表')
  const seen = requestFor(llm, '第三句：回到报表')
  assert.ok(seen.includes('第一句：我在做季度报表'), 'what came before the point comes along')
  assert.ok(!seen.includes('第二句：顺便聊聊午饭吃什么'), 'the message gone back over is left out')
  assert.ok(seen.includes('第三句：回到报表'))
})

test('going back to the words the user said finds that turn from the end, past repeats', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const { llm, bridge } = await setup(t)
  const agent = bridge()
  await agent.start()
  await agent.prompt('再说一遍')
  await agent.prompt('中间这句：蓝色雨伞')

  const forked = await agent.fork({ words: '中间这句：蓝色雨伞' })
  assert.equal(forked.ok, true, JSON.stringify(forked))
  await agent.prompt('换个说法：红色雨伞')
  const seen = requestFor(llm, '换个说法：红色雨伞')
  assert.ok(seen.includes('再说一遍') && !seen.includes('蓝色雨伞'), 'cut before the turn with those words, the one before it kept')

  await agent.prompt('再说一遍')
  const earliest = await agent.fork({ words: '再说一遍', occurrence: 1 })
  assert.equal(earliest.ok, true, JSON.stringify(earliest))
  await agent.prompt('从头来：绿色雨伞')
  assert.ok(!requestFor(llm, '从头来：绿色雨伞').includes('再说一遍'), 'the second match from the end is the first turn')

  assert.deepEqual(await agent.fork({ words: '没人说过这句' }), { ok: false, reason: 'invalid' })
})

test('forked into another directory, the session works there and keeps the conversation', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const { dir, llm, bridge } = await setup(t)
  const other = path.join(dir, 'other-project')
  fs.mkdirSync(other)
  const agent = bridge()
  await agent.start()
  await agent.prompt('记住这个暗号：蓝色鲸鱼')

  const forked = await agent.fork({ cwd: other })
  assert.equal(forked.ok, true, JSON.stringify(forked))
  assert.deepEqual([forked.info.resumed, forked.info.cwd], [true, other])

  await agent.prompt('换了个项目，继续')
  const seen = requestFor(llm, '换了个项目，继续')
  assert.ok(seen.includes('蓝色鲸鱼'), 'the whole conversation comes along to the new directory')
  assert.ok(seen.includes(JSON.stringify(`Current working directory: ${JSON.stringify(other)}`).slice(1, -1)), 'the model is told it works in the new directory now')
})

test('in the forked session the agent can still ask and be answered', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const { events, bridge } = await setup(t)
  const agent = bridge()
  await agent.start()
  await agent.prompt('你好')
  const forked = await agent.fork({ before: 1 })
  assert.equal(forked.ok, true, JSON.stringify(forked))
  assert.equal(forked.info.resumed, true, 'asked in the resumed fork, not in a fresh session opened instead')

  // The main conversation asks in text (clarify); the answer comes as the user's next request.
  await agent.prompt('明天天气怎么样')
  assert.ok(replies(events).join('').includes('你想看哪个城市的天气？'), 'the question shows from the forked session')
  await agent.prompt('上海')
  assert.ok(replies(events).join('').includes('按上海来看'))
})

test('forked with no point given while a turn is under way, the new session leaves that turn out', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const { events, llm, bridge } = await setup(t)
  const agent = bridge()
  await agent.start()
  await agent.prompt('记住这个暗号：蓝色鲸鱼')
  // A turn waiting on the user is under way (a server to set up, its card not answered): its words are in the log,
  // its end is not.
  const turn = agent.prompt('帮我接入演示服务')
  const card = await eventually(() => events.find((event) => event.type === 'permission'))
  assert.ok(card && typeof card.requestId === 'string', 'the turn waits on its approval card')

  const forked = await agent.fork({})
  assert.equal(forked.ok, true, JSON.stringify(forked))
  await agent.prompt('另起一件事')
  const seen = requestFor(llm, '另起一件事')
  assert.ok(seen.includes('蓝色鲸鱼'), 'the turns that ended come along')
  assert.ok(!seen.includes('帮我接入演示服务'), 'the turn under way, not answered yet, is left out')
  agent.respondPermission(card.requestId, 'reject-once')
  await turn.catch(() => {})
})

test('rewinding an earlier prompt ignores identical words repeated inside a later <quoted-reply>', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const { llm, bridge } = await setup(t)
  const agent = bridge()
  await agent.start()
  await agent.prompt('第一句暗号：紫藤花开', [], { sourceId: 'src-first', sourceText: '第一句暗号：紫藤花开' })
  const quoted = formatQuotedReply({
    messageId: 'm1',
    text: '已收到你的「第一句暗号：紫藤花开」，准备进一步处理。',
  })
  await agent.prompt(`${quoted}\n\n第二句：直接按刚才说的改`, [], { sourceId: 'src-second', sourceText: '第二句：直接按刚才说的改' })

  // Rewind Turn 0 even WITHOUT passing sourceId: <quoted-reply> in Turn 1 must not count as an occurrence!
  const forked = await agent.fork({ words: '第一句暗号：紫藤花开', occurrence: 0 })
  assert.equal(forked.ok, true, JSON.stringify(forked))

  await agent.prompt('全新起点：蓝色风暴')
  const seen = requestFor(llm, '全新起点：蓝色风暴')
  assert.equal(seen.includes('第一句暗号：紫藤花开'), false, 'Turn 0 must be rewound, not kept')
  assert.equal(seen.includes('第二句：直接按刚才说的改'), false, 'Turn 1 must be rewound too')
})
