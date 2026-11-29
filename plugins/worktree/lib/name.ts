import { randomBytes } from 'node:crypto'
import { BRANCH_PREFIX } from './types.ts'

const MAX_SLUG_CHARS = 32
const UUID_HEAD = /([0-9a-f]{6,8})/i

/** Normalize an optional model-supplied label into a flat lowercase slug safe for directory and branch names. */
export function sanitizeSlug(raw: string | undefined): string {
  if (typeof raw !== 'string') return 'task'
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^viva[/-]+/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_CHARS)
    .replace(/-+$/g, '')
  return cleaned.length > 0 ? cleaned : 'task'
}

function sessionTag(sessionId: string): string {
  const match = UUID_HEAD.exec(sessionId.replace(/-/g, ''))
  return (match?.[1] ?? randomBytes(3).toString('hex')).slice(0, 6).toLowerCase()
}

/**
 * Allocate a collision-resistant flat checkout directory name and matching `viva/<dirName>` branch.
 * Keeping the checkout directory flat avoids leaving empty intermediate folders under `.agents/worktrees/`.
 */
export function allocateWorktreeNames(sessionId: string, requestedName?: string): {
  readonly directoryName: string
  readonly branch: string
} {
  const slug = sanitizeSlug(requestedName)
  const sid = sessionTag(sessionId)
  const suffix = randomBytes(2).toString('hex')
  const directoryName = `${slug}-${sid}-${suffix}`
  return {
    directoryName,
    branch: `${BRANCH_PREFIX}${directoryName}`,
  }
}
