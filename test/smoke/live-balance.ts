import type { SmokeWindow } from './smoke-kit.ts'

export const BALANCE_STOP = 'DeepSeek API 余额不足，已中止本轮验收'

// Reuse the harness's error events on each existing page interaction. Assistant text,
// including quotations of provider errors, must never stop the suite.
export function guardLiveBalance(win: SmokeWindow) {
  let stopped = false
  const guard = `if (window.vivaSmokeEvents?.some(e => e.type === 'error' && /\\binsufficient balance\\b/i.test(e.message))) throw new Error('${BALANCE_STOP}');\n`
  const guarded: SmokeWindow = { webContents: {
    ...win.webContents,
    async executeJavaScript(code) {
      if (stopped) throw new Error(BALANCE_STOP)
      try {
        return await win.webContents.executeJavaScript(guard + code)
      } catch (error) {
        if (String(error).includes(BALANCE_STOP)) stopped = true
        throw error
      }
    },
  } }
  return { win: guarded, stopped: () => stopped }
}
