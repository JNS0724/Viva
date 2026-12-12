import { checkReadingLanguage } from './smoke-language-reading.ts'
import type { SmokeAppWindow } from './smoke-kit.ts'
import { capture, run, until, type SmokeHooks } from './smoke-kit.ts'

/** Runs against an isolated profile; no real model or user credentials are needed. */
export async function checkLanguage(win: SmokeAppWindow, outDir: string, hooks: SmokeHooks): Promise<string[]> {
  const problems: string[] = []
  await until(win, `!document.documentElement.hasAttribute('data-language-loading')`, 'language initialization')
  const before = await run(win, `window.agent.getInfo()`)
  await run(win, `window.agent.setLanguage('en')`)
  await until(win, `document.documentElement.lang === 'en' && document.querySelector('.setup-title')?.textContent === 'Connect a model'`, 'English setup')
  await capture(win, outDir, 'language-en-setup')
  await run(win, `document.querySelector('.setup-action').click()`)
  await until(win, `Boolean(document.querySelector('select[name="language"]'))`, 'language settings')
  await run(win, `(() => {
    const input = document.getElementById('settings-key'); input.value = 'unsaved-example'; input.focus(); input.setSelectionRange(2, 5);
  })()`)
  await run(win, `window.agent.setLanguage('zh-CN')`)
  await until(win, `document.getElementById('settings-title')?.textContent === '设置'`, 'Chinese settings')
  const preserved = await run(win, `(() => { const input = document.getElementById('settings-key'); return { value: input.value, start: input.selectionStart, end: input.selectionEnd, focused: input === document.activeElement }; })()`)
  if (preserved.value !== 'unsaved-example' || preserved.start !== 2 || preserved.end !== 5 || !preserved.focused) problems.push('Language switching lost unsaved input or selection: ' + JSON.stringify(preserved))
  await capture(win, outDir, 'language-zh-settings')
  await run(win, `(() => { const select = document.querySelector('select[name="language"]'); select.value = 'en'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`)
  await until(win, `document.getElementById('settings-title')?.textContent === 'Settings'`, 'English language control')
  await capture(win, outDir, 'language-en-settings')
  await win.setSize(921, 648)
  await until(win, `window.innerWidth <= 921`, 'narrow English window')
  await capture(win, outDir, 'language-en-narrow')
  const overflow = await run(win, `document.documentElement.scrollWidth > document.documentElement.clientWidth`)
  if (overflow) problems.push('English settings overflow the narrow window horizontally')
  // A broadcast must not replace a field while its input method owns composition.
  await run(win, `document.getElementById('settings-key').dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))`)
  await run(win, `window.agent.setLanguage('zh-CN')`)
  if (await run(win, `document.documentElement.lang !== 'en'`)) problems.push('Language changed during IME composition')
  await run(win, `document.getElementById('settings-key').dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))`)
  await until(win, `document.documentElement.lang === 'zh-CN'`, 'deferred language after composition')
  for (const locale of ['en', 'zh-CN', 'en']) {
    await run(win, `window.agent.setLanguage('${locale}')`)
    await until(win, `document.documentElement.lang === '${locale}'`, 'repeated language switch')
  }
  // Reuse identical state/objects across switches: these views have their own render caches.
  const mergedViews = await run(win, `(async () => {
    const { setLocale, getLocale } = await import('../shared/i18n/locale.js');
    const { initialState, reduce } = await import('./state.js');
    const { renderTasksPage } = await import('./view/tasks-page.js');
    const { renderTopicLabel } = await import('./view/topic-label.js');
    const { reviewView } = await import('./view/review.js');
    const { renderEarlier, openEarlierRow } = await import('./view/earlier.js');
    const original = getLocale();
    const dock = document.createElement('div'), controls = document.createElement('div');
    const handlers = new Proxy({}, { get: () => () => {} });
    const taskState = reduce(initialState, {type:'task_snapshot',snapshot:{taskId:'language-test',runId:'run-1',title:'User 标题',status:'running',currentAction:null,waitingFor:null,startedAt:1,updatedAt:1,endedAt:null,resultPreview:'',revision:1,taskSeq:0,opening:{words:'User text',task:{id:'language-test',title:'User 标题',words:'User text'},hostSession:null}}});
    const state = { ...reduce(taskState, { type: 'tasks_page_open', taskId: 'language-test' }), review: { ...initialState.review, loaded: true, hasMore: false } };
    const earlier = document.createElement('div');
    const earlierState = { ...state, earlier: { segments: [{ id: 'old', parentId: null, cwd: '/user/资料', createdAt: 1000,
      messages: [{ seq: 0, role: 'user', text: 'Original 原文', at: 1000 }] }], hasMore: false, loading: false } };
    const results = [];
    try {
      for (const locale of ['en', 'zh-CN', 'en']) {
        setLocale(locale);
        renderTasksPage(dock, state, handlers, 60000);
        renderTopicLabel(controls, { ...state, usage: null, topic: { ...state.topic, menu: true } }, handlers, { ready: true, busy: false });
        if (!controls.querySelector('.ctx-chip').textContent.includes('—%') || controls.querySelector('.ctx-bar i') || controls.querySelector('.ctx-menu-info > .mono')) throw Error('Unknown usage must not display an estimate');
        renderTopicLabel(controls, { ...state, usage: { used: 8000, size: 10000 }, topic: { ...state.topic, menu: true } }, handlers, { ready: true, busy: true });
        const chip = controls.querySelector('.ctx-chip[data-tone="full"]');
        if (!chip?.textContent.includes('8K / 10K') || !chip.textContent.includes('80%')) throw Error('Context button should show token counts and percentage');
        if (controls.querySelectorAll('.ctx-item:disabled').length !== 2 || !controls.textContent.includes('8,000 / 10,000')) throw Error('Context usage or busy state mismatch');
        renderEarlier(earlier, earlierState, handlers, 60000);
        if (!results.length) openEarlierRow(earlier, 'old-0');
        const review = document.createElement('div');
        review.replaceChildren(...reviewView(state, handlers, 60000).flat(Infinity).filter(Boolean));
        results.push({ locale, dock: dock.textContent, controls: controls.textContent, review: review.textContent,
          opened: earlier.querySelector('details.topic-old')?.open, original: earlier.querySelector('[data-msg="old-0"]')?.textContent });
      }
    } finally { setLocale(original); }
    return results;
  })()`)
  for (const view of mergedViews) {
    if (!view.dock.includes('User 标题')) problems.push('Merged views changed user content')
    if (!view.opened || !view.original?.includes('Original 原文')) problems.push('Language switching collapsed an open earlier topic')
    const expected = view.locale === 'en'
      ? ['Background', 'Clear context', 'With files']
      : ['后台', '清空上下文', '带文件']
    if (!view.dock.includes(expected[0]) || !view.controls.includes(expected[1]) || !view.review.includes(expected[2])) {
      problems.push('Merged tasks page, context controls or review kept stale language: ' + view.locale)
    }
  }
  const after = await run(win, `window.agent.getInfo()`)
  if (before.sessionId !== after.sessionId || before.mode !== after.mode) problems.push('Changing language changed the agent session')
  const desk = hooks.desk?.()
  if (desk) {
    await desk.force(true)
    await desk.openInput()
    const page = { webContents: (await desk.webContents()) }
    // The fresh profile opens the disconnected card. Publish a connected view separately to exercise the composer.
    await until(page, `document.documentElement.lang === 'en' &&
      document.querySelector('.isl[data-signal=offline] .isl-footer button')?.textContent === 'Open Settings' &&
      !document.querySelector('.isl-field')`, 'English desktop island disconnected card')
    await run(win, `window.agent.islandView({ form: 'idle', tone: 'idle', mood: 'idle', label: 'Idle', recent: [] })`)
    await until(page, `document.querySelector('.isl-field')?.getAttribute('aria-label') === 'Ask Viva, or drop files…'`, 'English desktop island composer')
    await run(page, `(() => {
      const field = document.querySelector('.isl-field'); field.value = 'island draft';
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await until(win, `document.getElementById('composer-input')?.value === 'island draft'`, 'shared desktop island draft')
    await run(win, `window.agent.setLanguage('zh-CN')`)
    await until(page, `document.documentElement.lang === 'zh-CN'`, 'desktop island language broadcast')
    // The locale redraw republishes the real setup state, replacing the connected fixture with its translated card.
    await until(page, `document.querySelector('.isl[data-signal=offline] .isl-footer button')?.textContent === '去设置' &&
      !document.querySelector('.isl-field')`, 'Chinese desktop island disconnected card')
    await run(win, `window.agent.islandView({ form: 'idle', tone: 'idle', mood: 'idle', label: '待命', recent: [] })`)
    await until(page, `document.querySelector('.isl-field')?.getAttribute('aria-label') === '问 Viva，或拖入文件…'`, 'Chinese desktop island text')
    if (await run(page, `document.querySelector('.isl-field')?.value !== 'island draft'`)) problems.push('Desktop island lost its draft during language switching')
    await desk.force(false)
  } else problems.push('Desktop island missing from language smoke')
  problems.push(...await checkReadingLanguage(win))
  return problems
}
