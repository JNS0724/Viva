import { DatabaseSync } from 'node:sqlite'
import { APP_DB_PRAGMAS } from '../../src/backend/app-db.ts'
import { createRequestStore } from '../../src/backend/request-store.ts'
import { createRequestRuntime, type RequestTasks } from '../../src/backend/request-runtime.ts'

/** Task actions nobody should ask for: a test that expects one passes its own. */
const NO_TASKS: RequestTasks = {
  start: async () => { throw new Error('no task runtime in this test') },
  message: async () => { throw new Error('no task runtime in this test') },
  stop: async () => { throw new Error('no task runtime in this test') },
}

/**
 * The app's request runtime (src/backend/request-runtime.ts) over a database of its own, for a bridge under test
 * (its `routing`): requests are kept and decided as in the app, without the event core.
 */
export function testRequests({ tasks = NO_TASKS }: { tasks?: RequestTasks } = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec(APP_DB_PRAGMAS)
  const store = createRequestStore({ db })
  const runtime = createRequestRuntime({ store, apply: (_kind, _data, write) => ({ value: write() }), tasks })
  return { ...runtime, store }
}
