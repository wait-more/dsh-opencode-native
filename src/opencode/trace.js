/* Opt-in import diagnostics. Enabled only when <DSH_HOME>/opencode-native/import-trace.on exists. */

import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './session-map.js'

export function traceImport(env, event, fields = {}) {
  try {
    const dir = dataDir(env)
    if (!existsSync(join(dir, 'import-trace.on'))) return
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'import-trace.log'), `${new Date().toISOString()} ${process.pid} ${event} ${JSON.stringify(fields)}\n`)
  } catch { /* diagnostics must never break import */ }
}
