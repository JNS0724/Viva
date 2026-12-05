import { test, expect, type Page } from '@playwright/test'
import { once } from 'node:events'
import fs from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { startFakeLlm } from '../fixtures/fake-llm.ts'
import { objectOf } from '../../src/shared/unknown-value.ts'
import { configureFakeProvider, launchSmokeApplication, type SmokeApplication } from './application.ts'
import { createOwnedProfile, disposeOwnedProfile } from './owned-profile.ts'
import { submit } from './smoke-kit.ts'

const cookie = 'viva_browser_fixture_secret=chrome-smoke-login'
const account = '浏览器冒烟账号'

async function fixture() {
  const pending = new Map<string, ServerResponse>()
  const checked = new Set<string>()
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    if (request.url === '/login') {
      response.setHeader('Set-Cookie', `${cookie}; Path=/; HttpOnly; SameSite=Lax`)
      response.end('<h1>登录成功</h1>')
      return
    }
    if (!(request.headers.cookie ?? '').split('; ').includes(cookie)) {
      response.writeHead(401).end('<h1>请登录</h1>')
      return
    }
    const visit = request.url?.match(/^\/task-([ab])$/)?.[1]
    if (visit) {
      pending.set(visit, response)
      // Neither task can reach its page until both real Chrome contexts have made their requests.
      if (pending.size === 2) for (const [id, waiting] of pending) {
        waiting.setHeader('Set-Cookie', `viva_context=${id}; Path=/; HttpOnly; SameSite=Lax`)
        waiting.end(`<h1>后台任务 ${id}</h1><a href="/verify-${id}">验证任务</a>`)
      }
      return
    }
    const check = request.url?.match(/^\/verify-([ab])$/)?.[1]
    if (check && request.headers.cookie?.split('; ').includes(`viva_context=${check}`)) {
      checked.add(check)
      response.end(`<h1>VIVA-CONTEXT-${check}</h1>`)
      return
    }
    response.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No browser fixture address')
  return {
    origin: `http://127.0.0.1:${address.port}`, checked,
    async close() {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

type Approval = { requestId: string; taskId: string; title: unknown }
declare global { interface Window { recordBrowserApproval?: (event: unknown) => void } }

function approvalsFrom(page: Page) {
  const pending: Approval[] = []
  async function take(count = 1) {
    await expect.poll(() => pending.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(count)
    return pending.splice(0, count)
  }
  return {
    async listen() {
      await page.exposeFunction('recordBrowserApproval', (raw: unknown) => {
        const event = objectOf(raw)
        if (event?.type === 'permission' && typeof event.requestId === 'string' && typeof event.taskId === 'string') {
          pending.push({ requestId: event.requestId, taskId: event.taskId, title: objectOf(event.toolCall)?.title })
        }
      })
      await page.evaluate(() => { window.agent.onEvent(event => window.recordBrowserApproval?.(event)) })
    },
    take,
    async allow(count = 1) {
      const selected = await take(count)
      for (const item of selected) await page.evaluate(id => window.agent.respondPermission(id, 'allow-once'), item.requestId)
      return selected
    },
  }
}

test('only background tasks can use Chrome, request to save automatically, and reuse the login after restart @browser', async ({}, info) => {
  const web = await fixture()
  const mainToolLists: string[][] = []
  const model = await startFakeLlm({ decideFirst: (raw) => {
    const request = raw as { tools?: { name: string }[], messages: { role?: string; content?: unknown }[] }
    const tools = request.tools?.map(item => item.name) ?? []
    if (tools.includes('commit_route')) { mainToolLists.push(tools); return null }
    if (!tools.includes('browser_open')) return null
    const last = request.messages.at(-1)
    const contents = Array.isArray(last?.content) ? last.content : []
    const toolResult = contents.find(item => objectOf(item)?.type === 'tool_result')
    const task = request.messages.filter(message => message.role === 'user').flatMap(message => {
      const blocks: unknown[] = Array.isArray(message.content) ? message.content : [{ type: 'text', text: message.content }]
      return blocks.flatMap(block => {
        const part = objectOf(block)
        return part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []
      })
    }).findLast(text => /BROWSER-(?:LOGIN|TASK-[ab])/.test(text)) ?? ''
    const match = task.match(/BROWSER-TASK-([ab])/)
    if (toolResult) {
      const text = JSON.stringify(objectOf(toolResult)?.content)
      if (objectOf(toolResult)?.is_error) return { text: `浏览器失败 ${text}` }
      if (match) {
        const ref = text.match(/验证任务.*?\[ref=((?:f\d+)?e\d+)\]/)?.[1]
        if (ref) return { tool: { name: 'browser_click', input: { target: ref } } }
        return { text: text.includes(`VIVA-CONTEXT-${match[1]}`) ? `任务 ${match[1]} 已验证` : `页面异常 ${text}` }
      }
      return { text: text.includes('未保存') ? '登录未保存' : '登录已保存' }
    }
    if (task.includes('BROWSER-LOGIN')) return { tool: { name: 'browser_login', input: { url: `${web.origin}/login`, account } } }
    if (match) return { tool: { name: 'browser_open', input: { url: `${web.origin}/task-${match[1]}`, account } } }
    return null
  } })
  const profile = createOwnedProfile(path.join(os.tmpdir(), 'viva-smoke-profiles'), 'browser')
  fs.writeFileSync(path.join(profile.userData, 'preferences.json'), JSON.stringify({ language: 'zh-CN' }))
  let application: SmokeApplication | null = null
  let passed = false
  try {
    application = await launchSmokeApplication({ profile, outputDirectory: info.outputPath('login'), bridge: 'real', model })
    await configureFakeProvider(application, model)
    let approvals = approvalsFrom(application.page)
    await approvals.listen()
    const accountFile = path.join(profile.userData, 'browser-accounts.json')
    for (const choice of ['拒绝', '允许']) {
      await submit(application.window, '后台做：BROWSER-LOGIN')
      const [opening] = await approvals.allow()
      const [saving] = await approvals.take()
      expect(saving.taskId).toBe(opening.taskId)
      expect(saving.title).toBe(`保存 ${web.origin} 的登录「${account}」`)
      expect(fs.existsSync(accountFile)).toBe(false)
      const requestCard = application.page.locator('.confirm').filter({ hasText: `保存 ${web.origin} 的登录「${account}」` })
      await requestCard.getByRole('button', { name: choice, exact: true }).click()
      const loginCard = application.page.locator(`.task-card[data-task="${opening.taskId}"]`)
      await expect(loginCard).toHaveAttribute('data-status', 'done', { timeout: 30_000 })
      if (choice === '拒绝') expect(fs.existsSync(accountFile)).toBe(false)
    }
    await expect.poll(() => fs.existsSync(accountFile)).toBe(true)
    const saved = fs.readFileSync(accountFile, 'utf8')
    expect(saved).toContain(account)
    expect(saved).not.toContain(cookie)

    await application.close()
    application = null
    application = await launchSmokeApplication({ profile, outputDirectory: info.outputPath('relaunch'), bridge: 'real', model, waitForAgent: true })
    approvals = approvalsFrom(application.page)
    await approvals.listen()
    await submit(application.window, '后台做：BROWSER-TASK-a')
    await expect(application.page.locator('#send-btn')).toHaveAttribute('data-busy', 'false')
    await submit(application.window, '后台做：BROWSER-TASK-b')
    const opened = await approvals.allow(2)
    expect(new Set(opened.map(item => item.taskId)).size).toBe(2)
    await approvals.allow(2)
    await expect.poll(() => [...web.checked].sort(), { timeout: 25_000 }).toEqual(['a', 'b'])
    for (const item of opened) await expect(application.page.locator(`.task-card[data-task="${item.taskId}"]`)).toHaveAttribute('data-status', 'done')
    expect(mainToolLists.length).toBeGreaterThan(0)
    expect(mainToolLists.some(tools => tools.some(name => name.startsWith('browser_')))).toBe(false)
    passed = true
  } finally {
    try { await application?.close() }
    finally {
      await Promise.all([model.close(), web.close()])
      if (passed) disposeOwnedProfile(profile)
    }
  }
})
