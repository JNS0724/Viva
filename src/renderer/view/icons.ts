const NS = 'http://www.w3.org/2000/svg'

const ICONS = {
  terminal: [['rect', { x: 2, y: 4, width: 20, height: 16, rx: 3 }], ['path', { d: 'm6 9 3 3-3 3m6 0h5' }]],
  clear: [['path', { d: 'm3 15 11-11a2 2 0 0 1 3 0l4 4a2 2 0 0 1 0 3l-9 9H8l-5-5Zm5-5 8 7m-5 3h10' }]],
  outline: [['path', { d: 'M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11' }]],
  quote: [['path', { d: 'M10 6H4v7h6v-2c0 5-2 7-5 8M20 6h-6v7h6v-2c0 5-2 7-5 8' }]],
  wrap: [['path', { d: 'M3 6h18M3 11h14a4 4 0 0 1 0 8h-4m3-3-3 3 3 3M3 16h5' }]],
  expand: [['path', { d: 'M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5' }]],
  collapse: [['path', { d: 'M4 9h5V4m11 5h-5V4M4 15h5v5m11-5h-5v5' }]],
  refresh: [['path', { d: 'M20 5v6h-6m6 0a8 8 0 1 0-2 7' }]],
  layers: [['path', { d: 'M2 8l10-5 10 5-10 5zM2 12l10 5 10-5M2 16l10 5 10-5' }]],
  plus: [['path', { d: 'M12 5v14M5 12h14' }]],
  panel: [['rect', { x: 3, y: 4, width: 18, height: 16, rx: 2 }], ['path', { d: 'M15 4v16' }]],
  send: [['path', { d: 'M12 19V5M6 11l6-6 6 6' }]],
  down: [['path', { d: 'M12 5v14M6 13l6 6 6-6' }]],
  stop: [['rect', { x: 7, y: 7, width: 10, height: 10, rx: 2, fill: 'currentColor' }]],
  close: [['path', { d: 'M6 6l12 12M18 6L6 18' }]],
  chevronUp: [['path', { d: 'M6 15l6-6 6 6' }]],
  chevron: [['path', { d: 'M6 9l6 6 6-6' }]],
  back: [['path', { d: 'M15 6l-6 6 6 6' }]],
  forward: [['path', { d: 'M9 6l6 6-6 6' }]],
  chevronsLeft: [['path', { d: 'M11 17l-5-5 5-5M18 17l-5-5 5-5' }]],
  chevronsRight: [['path', { d: 'M13 17l5-5-5-5M6 17l5-5-5-5' }]],
  branch: [['circle', { cx: 6, cy: 6, r: 2.5 }], ['circle', { cx: 18, cy: 6, r: 2.5 }], ['circle', { cx: 6, cy: 18, r: 2.5 }], ['path', { d: 'M6 8.5v7M18 8.5a6 6 0 0 1-6 6H6' }]],
  external: [['path', { d: 'M7 17L17 7M9 7h8v8' }]],
  trace: [['path', { d: 'M3 12h4l3-8 4 16 3-8h4' }]],
  globe: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18' }]],
  file: [['path', { d: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z' }], ['path', { d: 'M14 3v5h5' }]],
  folder: [['path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }]],
  mail: [['rect', { x: 3, y: 5, width: 18, height: 14, rx: 2 }], ['path', { d: 'M3 7l9 6 9-6' }]],
  history: [['path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' }], ['path', { d: 'M3 3v5h5M12 7v5l3 2' }]],
  more: [['circle', { cx: 5, cy: 12, r: 1.4, fill: 'currentColor' }], ['circle', { cx: 12, cy: 12, r: 1.4, fill: 'currentColor' }], ['circle', { cx: 19, cy: 12, r: 1.4, fill: 'currentColor' }]],
  search: [['circle', { cx: 11, cy: 11, r: 7 }], ['path', { d: 'M20 20l-3.5-3.5' }]],
  lock: [['rect', { x: 5, y: 10, width: 14, height: 10, rx: 2 }], ['path', { d: 'M8 10V7a4 4 0 0 1 8 0v3' }]],
  gear: [['circle', { cx: 12, cy: 12, r: 3 }], ['path', { d: 'M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1' }]],
}

/** Stroke icon that inherits `currentColor`; hidden from assistive tech (buttons carry aria-label). */
export function icon(name: keyof typeof ICONS, size = 18): SVGSVGElement {
  const svg = document.createElementNS(NS, 'svg')
  const attrs = {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': 1.9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  }
  for (const [key, value] of Object.entries(attrs)) svg.setAttribute(key, String(value))
  for (const [tag, shapeAttrs] of (ICONS[name] ?? []) as Array<[string, Record<string, unknown>]>) {
    const shape = document.createElementNS(NS, tag)
    for (const [key, value] of Object.entries(shapeAttrs)) shape.setAttribute(key, String(value))
    svg.append(shape)
  }
  return svg
}
