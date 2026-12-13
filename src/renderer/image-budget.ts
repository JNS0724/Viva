/** Read only the header, before Chromium allocates a decoded bitmap. Unknown sizes stay external. */
export function imagePixels(url: string): number {
  const split = url.indexOf(',')
  if (split < 0) return Infinity
  const data = atob(url.slice(split + 1, split + 1 + 131072))
  const u8 = (i: number) => data.charCodeAt(i)
  const le = (i: number) => u8(i) + 256 * u8(i + 1)
  const be = (i: number) => u8(i) * 256 + u8(i + 1)
  const big = (i: number) => be(i) * 65536 + be(i + 2)
  const area = (x: number, y: number) => x > 0 && y > 0 ? x * y : Infinity
  if (data.startsWith('\x89PNG\r\n\x1a\n') && data.slice(12, 16) === 'IHDR') return area(big(16), big(20))
  if (data.startsWith('GIF8')) return area(le(6), le(8))
  if (data.startsWith('RIFF') && data.slice(8, 12) === 'WEBP') {
    const tag = data.slice(12, 16)
    if (tag === 'VP8X') return area(le(24) + 65536 * u8(26) + 1, le(27) + 65536 * u8(29) + 1)
    if (tag === 'VP8 ') return area(le(26) & 16383, le(28) & 16383)
    if (tag === 'VP8L') return area((le(21) & 16383) + 1, ((le(22) >> 6) + u8(24) * 1024 & 16383) + 1)
  }
  if (be(0) === 0xffd8) {
    for (let i = 2; i + 8 < data.length && u8(i) === 255;) {
      const marker = u8(i + 1)
      if (marker >= 0xc0 && marker <= 0xc3) return area(be(i + 5), be(i + 7))
      if (marker === 0xda || marker === 0xd9 || be(i + 2) < 2) break
      i += 2 + be(i + 2)
    }
  }
  return Infinity
}

export const MAX_IMAGE_PIXELS = 12_000_000
