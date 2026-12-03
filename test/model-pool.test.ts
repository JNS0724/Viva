import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createModelPool, isRateLimitFailureCode, type PoolCandidate } from '../src/shared/model-pool.ts'

const CANDIDATES: readonly PoolCandidate[] = [
  { provider: 'custom-a', model: 'm-main', supportsImage: false, contextWindow: 131072 },
  { provider: 'custom-a', model: 'm-text', supportsImage: false, contextWindow: 131072 },
  { provider: 'custom-a', model: 'm-vision', supportsImage: true, contextWindow: 262144 },
  { provider: 'custom-b', model: 'b-text', supportsImage: false, contextWindow: 131072 },
  { provider: 'custom-b', model: 'b-vision', supportsImage: true, contextWindow: 262144 },
]

test('normal traffic avoids the foreground model and spreads evenly across all peer models in the preferred provider', () => {
  let now = 1_000
  const pool = createModelPool({ now: () => now })
  const foregroundRoute = { provider: 'custom-a', model: 'm-main' }

  // Task 1 and Task 2 pick before opening streams: pre-stream reservations keep them on distinct non-foreground models.
  const first = pool.pick({
    candidates: CANDIDATES,
    preferredProvider: 'custom-a',
    foregroundRoute,
    callerId: 'task-1',
  })
  const second = pool.pick({
    candidates: CANDIDATES,
    preferredProvider: 'custom-a',
    foregroundRoute,
    callerId: 'task-2',
  })

  assert.deepEqual(first, { provider: 'custom-a', model: 'm-text' })
  assert.deepEqual(second, { provider: 'custom-a', model: 'm-vision' })

  // Sticky route retains the model for the same caller across tool steps, without crossing into custom-b.
  const stepTwo = pool.pick({
    candidates: CANDIDATES,
    preferredProvider: 'custom-a',
    foregroundRoute,
    callerId: 'task-1',
    activeSessions: [
      { id: 'task-1', route: first! },
      { id: 'task-2', route: second! },
    ],
    stickyRoute: first,
  })
  assert.deepEqual(stepTwo, first)
})

test('require-image strictly selects image-capable models, falls back cross-provider for vision, and never returns text-only models', () => {
  let now = 5_000
  const pool = createModelPool({ now: () => now })

  // Picks custom-a's vision model first.
  const sameProviderVision = pool.decide({
    candidates: CANDIDATES,
    preferredProvider: 'custom-a',
    foregroundRoute: { provider: 'custom-a', model: 'm-main' },
    modality: 'require-image',
  })
  assert.deepEqual(sameProviderVision, { ok: true, route: { provider: 'custom-a', model: 'm-vision' } })

  // When custom-a's vision model hits 429, require-image falls back to custom-b's healthy vision model rather than m-text.
  pool.markRateLimited({ provider: 'custom-a', model: 'm-vision' }, { kind: 'rate_limit' })
  const crossProviderVision = pool.decide({
    candidates: CANDIDATES,
    preferredProvider: 'custom-a',
    modality: 'require-image',
    requireHealthy: true,
  })
  assert.deepEqual(crossProviderVision, { ok: true, route: { provider: 'custom-b', model: 'b-vision' } })

  // Text-only candidate pool never falsely satisfies require-image.
  const textOnlyPool = CANDIDATES.filter(item => !item.supportsImage)
  const none = pool.decide({
    candidates: textOnlyPool,
    preferredProvider: 'custom-a',
    modality: 'require-image',
  })
  assert.deepEqual(none, { ok: false, reason: 'no-image-candidates' })
  assert.equal(pool.pick({ candidates: textOnlyPool, modality: 'require-image' }), null)
})

test('rate-limit exponential backoff reaches 300s, honors Retry-After, ignores stale pre-429 completions, and gates post-cooldown probes', () => {
  let now = 10_000
  const pool = createModelPool({ now: () => now })
  const route = { provider: 'custom-a', model: 'm-text' }

  // Stream A starts BEFORE rate limit on Stream B.
  const leaseA = pool.acquire(route)
  now += 100
  const leaseB = pool.acquire(route)
  now += 50

  // Hit 1: 30s cooldown.
  const firstUntil = pool.markRateLimited(route, { kind: 'rate_limit' })
  leaseB()
  assert.equal(firstUntil, now + 30_000)
  assert.equal(pool.isCoolingDown(route), true)

  // Stream A finishes normally AFTER Stream B hit 429: stale startedAt must NOT clear the cooldown!
  now += 50
  pool.markHealthy(route, leaseA.startedAt)
  leaseA()
  assert.equal(pool.isCoolingDown(route), true)

  // Hits 2..5 escalate 60s -> 120s -> 240s -> 300s cap.
  const expected = [60_000, 120_000, 240_000, 300_000]
  for (const duration of expected) {
    now += 10
    assert.equal(pool.markRateLimited(route, { kind: 'rate_limit' }), now + duration)
  }

  // Larger upstream Retry-After overrides computed backoff.
  now += 10
  assert.equal(pool.markRateLimited(route, { kind: 'rate_limit', retryAfterMs: 420_000 }), now + 420_000)

  // Advance past cooldown expiry: first probe is admitted; while it is in flight, concurrent callers avoid stampeding it.
  now += 420_001
  const probeChoices: PoolCandidate[] = [route, { provider: 'custom-b', model: 'b-text' }]
  assert.deepEqual(pool.pick({ candidates: probeChoices, preferredProvider: 'custom-a', requireHealthy: true }), route)
  const probeLease = pool.acquire(route)
  assert.deepEqual(
    pool.pick({ candidates: probeChoices, preferredProvider: 'custom-a', requireHealthy: true }),
    { provider: 'custom-b', model: 'b-text' },
    'while the post-cooldown probe is in flight, a second caller uses a healthy fallback instead of stampeding',
  )

  // Once the probe succeeds (startedAt >= lastRateLimitedAt), cooldown and consecutive count reset cleanly.
  now += 100
  pool.markHealthy(route, probeLease.startedAt)
  probeLease()
  assert.equal(pool.statusOf(route).consecutiveLimits, 0)
  assert.equal(pool.isCoolingDown(route), false)
})

test('cross-provider fallback activates when preferred provider is cooling down or hits ACCOUNT_QUOTA, and reports earliest retryAt when all cool down', () => {
  let now = 1_000
  const pool = createModelPool({ now: () => now })

  assert.equal(isRateLimitFailureCode('RATE_LIMIT'), 'rate_limit')
  assert.equal(isRateLimitFailureCode('QUOTA'), 'quota')
  assert.equal(isRateLimitFailureCode('ACCOUNT_QUOTA'), 'account_quota')
  assert.equal(isRateLimitFailureCode('AUTH'), null)

  // Account-level quota cools down every model under custom-a at once, immediately routing to custom-b.
  pool.markRateLimited({ provider: 'custom-a', model: 'm-main' }, { kind: 'account_quota' })
  assert.equal(pool.isCoolingDown({ provider: 'custom-a', model: 'm-text' }), true)
  assert.deepEqual(
    pool.pick({ candidates: CANDIDATES, preferredProvider: 'custom-a', requireHealthy: true }),
    { provider: 'custom-b', model: 'b-text' },
  )

  // Cool down custom-b with a shorter Retry-After / rate-limit (30s vs 300s on custom-a).
  now += 1_000
  const bTextUntil = pool.markRateLimited({ provider: 'custom-b', model: 'b-text' }, { kind: 'rate_limit' })
  pool.markRateLimited({ provider: 'custom-b', model: 'b-vision' }, { kind: 'rate_limit', retryAfterMs: 90_000 })

  const allCooling = pool.decide({ candidates: CANDIDATES, preferredProvider: 'custom-a', requireHealthy: true })
  assert.deepEqual(allCooling, { ok: false, reason: 'all-cooling-down', retryAt: bTextUntil })
})

test('same-millisecond pre-429 stream completion never clears cooldown, and post-cooldown probe claim prevents pre-acquire stampede', () => {
  let now = 5_000
  const pool = createModelPool({ now: () => now })
  const primary: PoolCandidate = { provider: 'custom-a', model: 'm-text' }
  const backup: PoolCandidate = { provider: 'custom-b', model: 'b-text' }
  const choices = [primary, backup]

  // Stream A starts, Stream B starts and hits 429 in the exact same millisecond, then Stream A finishes OK.
  const leaseA = pool.acquire(primary)
  const leaseB = pool.acquire(primary)
  pool.markRateLimited(primary, { kind: 'rate_limit' })
  leaseB()
  pool.markHealthy(primary, leaseA)
  leaseA()
  assert.equal(pool.isCoolingDown(primary), true, 'same-millisecond earlier stream must not clear newer cooldown')

  // Advance past cooldown: two callers call decide() before the first stream acquires.
  now += 31_000
  const firstPick = pool.pick({ candidates: choices, preferredProvider: 'custom-a', callerId: 'task-1', requireHealthy: true })
  const secondPick = pool.pick({ candidates: choices, preferredProvider: 'custom-a', callerId: 'task-2', requireHealthy: true })
  assert.deepEqual(firstPick, primary)
  assert.deepEqual(secondPick, backup, 'second concurrent caller before acquire() uses healthy peer instead of double-probing')
})

test('peek selects the idle non-foreground candidate without advancing round-robin order, reserving, or claiming probes', () => {
  let now = 2_000
  const pool = createModelPool({ now: () => now })
  const foregroundRoute = { provider: 'custom-a', model: 'm-main' }

  assert.deepEqual(pool.pick({ candidates: CANDIDATES, preferredProvider: 'custom-a', foregroundRoute, peek: true }), {
    provider: 'custom-a',
    model: 'm-text',
  })
  assert.deepEqual(pool.pick({ candidates: CANDIDATES, preferredProvider: 'custom-a', foregroundRoute, peek: true }), {
    provider: 'custom-a',
    model: 'm-text',
  })
  // First real task assignment still receives m-text because peek did not mutate lastAssignedSeq.
  assert.deepEqual(pool.pick({ candidates: CANDIDATES, preferredProvider: 'custom-a', foregroundRoute, callerId: 'task-1' }), {
    provider: 'custom-a',
    model: 'm-text',
  })
})

test('candidate list order defines selection priority: idle top-priority models are reused sequentially and spill over to lower-priority models when busy or rate-limited', () => {
  let now = 20_000
  const pool = createModelPool({ now: () => now })
  const foregroundRoute = { provider: 'custom-a', model: 'm-main' }
  const ordered: readonly PoolCandidate[] = [
    { provider: 'custom-a', model: 'm-main' },
    { provider: 'custom-a', model: 'm-p1' },
    { provider: 'custom-a', model: 'm-p2' },
    { provider: 'custom-a', model: 'm-p3' },
  ]

  // 1. Sequential tasks keep reusing m-p1 once idle, rather than round-robining down to m-p2 / m-p3.
  const run1 = pool.pick({ candidates: ordered, preferredProvider: 'custom-a', foregroundRoute, callerId: 'seq-1' })
  assert.deepEqual(run1, { provider: 'custom-a', model: 'm-p1' })
  const lease1 = pool.acquire(run1!, 'seq-1')
  now += 500
  pool.markHealthy(run1!, lease1)
  lease1()
  pool.releaseReservation('seq-1')

  const run2 = pool.pick({ candidates: ordered, preferredProvider: 'custom-a', foregroundRoute, callerId: 'seq-2' })
  assert.deepEqual(run2, { provider: 'custom-a', model: 'm-p1' }, 'idle top-priority worker is reused on the next task')

  // 2. While seq-2 is running on m-p1 (active stream), concurrent tasks spill over in priority order: m-p2 -> m-p3.
  const lease2 = pool.acquire(run2!, 'seq-2')
  const concurrentA = pool.pick({
    candidates: ordered,
    preferredProvider: 'custom-a',
    foregroundRoute,
    callerId: 'conc-a',
    activeSessions: [{ id: 'seq-2', route: run2! }],
  })
  const concurrentB = pool.pick({
    candidates: ordered,
    preferredProvider: 'custom-a',
    foregroundRoute,
    callerId: 'conc-b',
    activeSessions: [
      { id: 'seq-2', route: run2! },
      { id: 'conc-a', route: concurrentA! },
    ],
  })
  assert.deepEqual(concurrentA, { provider: 'custom-a', model: 'm-p2' })
  assert.deepEqual(concurrentB, { provider: 'custom-a', model: 'm-p3' })

  // 3. Once seq-2, conc-a, and conc-b finish, priority snaps back to m-p1; reordering the list flips priority immediately.
  lease2()
  pool.releaseReservation('seq-2')
  pool.releaseReservation('conc-a')
  pool.releaseReservation('conc-b')

  const reordered: readonly PoolCandidate[] = [
    { provider: 'custom-a', model: 'm-main' },
    { provider: 'custom-a', model: 'm-p3' },
    { provider: 'custom-a', model: 'm-p1' },
    { provider: 'custom-a', model: 'm-p2' },
  ]
  assert.deepEqual(
    pool.pick({ candidates: reordered, preferredProvider: 'custom-a', foregroundRoute, callerId: 'after-reorder' }),
    { provider: 'custom-a', model: 'm-p3' },
    'moving m-p3 above m-p1 makes m-p3 the preferred idle worker',
  )
  pool.releaseReservation('after-reorder')

  // 4. Explicit equal priority tiers still balance load across same-tier peers before touching lower tiers.
  const tiered: readonly PoolCandidate[] = [
    { provider: 'custom-a', model: 'tier1-a', priority: 0 },
    { provider: 'custom-a', model: 'tier1-b', priority: 0 },
    { provider: 'custom-a', model: 'tier2-backup', priority: 1 },
  ]
  const t1 = pool.pick({ candidates: tiered, preferredProvider: 'custom-a' })
  const l1 = pool.acquire(t1!)
  l1()
  const t2 = pool.pick({ candidates: tiered, preferredProvider: 'custom-a' })
  assert.deepEqual(t1, { provider: 'custom-a', model: 'tier1-a' })
  assert.deepEqual(t2, { provider: 'custom-a', model: 'tier1-b' }, 'equal explicit priority peers balance via rolling starts')

  // 5. Cross-provider fallback applies row priority within each provider while balancing across backup providers' #1 models.
  const multiProvider: readonly PoolCandidate[] = [
    { provider: 'custom-primary', model: 'p-1' },
    { provider: 'custom-backup-1', model: 'b1-top' },
    { provider: 'custom-backup-1', model: 'b1-low' },
    { provider: 'custom-backup-2', model: 'b2-top' },
    { provider: 'custom-backup-2', model: 'b2-low' },
  ]
  pool.markRateLimited({ provider: 'custom-primary', model: 'p-1' }, { kind: 'account_quota' })
  const fb1 = pool.pick({ candidates: multiProvider, preferredProvider: 'custom-primary', requireHealthy: true })
  const fbLease1 = pool.acquire(fb1!)
  fbLease1()
  const fb2 = pool.pick({ candidates: multiProvider, preferredProvider: 'custom-primary', requireHealthy: true })
  assert.deepEqual(fb1, { provider: 'custom-backup-1', model: 'b1-top' })
  assert.deepEqual(fb2, { provider: 'custom-backup-2', model: 'b2-top' }, 'balances across healthy backup providers using each provider\'s #1 model')

  // 6. A text-only row ahead of a vision row in one backup provider does not starve it against another backup provider,
  //    and built-in deepseek-official models continue balancing evenly.
  const mixedVisionBackups: readonly PoolCandidate[] = [
    { provider: 'custom-primary', model: 'p-text', supportsImage: false },
    { provider: 'custom-backup-a', model: 'ba-text', supportsImage: false },
    { provider: 'custom-backup-a', model: 'ba-vision', supportsImage: true },
    { provider: 'custom-backup-b', model: 'bb-vision', supportsImage: true },
  ]
  const v1 = pool.pick({ candidates: mixedVisionBackups, preferredProvider: 'custom-primary', modality: 'require-image' })
  const vl1 = pool.acquire(v1!)
  vl1()
  const v2 = pool.pick({ candidates: mixedVisionBackups, preferredProvider: 'custom-primary', modality: 'require-image' })
  assert.deepEqual(v1, { provider: 'custom-backup-a', model: 'ba-vision' })
  assert.deepEqual(v2, { provider: 'custom-backup-b', model: 'bb-vision' })

  const stockPool = createModelPool({ now: () => now })
  const stockCandidates: readonly PoolCandidate[] = [
    { provider: 'deepseek-official', model: 'deepseek-flash' },
    { provider: 'deepseek-official', model: 'deepseek-reasoner' },
  ]
  const s1 = stockPool.pick({ candidates: stockCandidates, preferredProvider: 'deepseek-official' })
  const sl1 = stockPool.acquire(s1!)
  sl1()
  const s2 = stockPool.pick({ candidates: stockCandidates, preferredProvider: 'deepseek-official' })
  assert.deepEqual(s1, { provider: 'deepseek-official', model: 'deepseek-flash' })
  assert.deepEqual(s2, { provider: 'deepseek-official', model: 'deepseek-reasoner' }, 'built-in DeepSeek models keep equal load balancing')
})
