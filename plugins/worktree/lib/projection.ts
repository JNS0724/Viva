import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import { CREATED_RECORD, type WorktreeRecord } from './types.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:viva-worktree/created': WorktreeRecord
  }
}

export interface VivaWorktreeProjectionState {
  readonly created: readonly WorktreeRecord[]
  readonly inheritedEventCount: number
}

export const worktreeRecordSchema: z.ZodType<WorktreeRecord> = z.object({
  repositoryRoot: z.string().min(1),
  commonDir: z.string().min(1),
  worktreePath: z.string().min(1),
  branch: z.string().min(1),
  baseCommit: z.string().min(1),
}).strict()

const stateSchema: z.ZodType<VivaWorktreeProjectionState> = z.object({
  created: z.array(worktreeRecordSchema),
  inheritedEventCount: z.number().int().nonnegative(),
}).strict()

/**
 * Fold session-owned `plugin:viva-worktree/created` records.
 * Records inside `inheritedEventCount` belong to a fork ancestor and do not grant write ownership to the fork child.
 * No `wire` view is published so host-local paths stay inside the host process.
 */
export const vivaWorktreeProjection = {
  key: 'vivaWorktree',
  stateVersion: 1,
  stateSchema,
  init: (_header, inheritedEventCount) => ({ created: [], inheritedEventCount }),
  apply: (state, event: SessionEvent): VivaWorktreeProjectionState => {
    const record = pluginRecordOf(event)
    if (record?.type !== CREATED_RECORD || record.seq < state.inheritedEventCount) return state
    const parsed = worktreeRecordSchema.safeParse(record.data)
    if (!parsed.success) return state
    const filtered = state.created.filter(item => item.repositoryRoot !== parsed.data.repositoryRoot)
    return { ...state, created: [...filtered, parsed.data] }
  },
} satisfies ProjectionDefinition<'vivaWorktree', VivaWorktreeProjectionState>
