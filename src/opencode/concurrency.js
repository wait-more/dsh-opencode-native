/* Adaptive, bounded import concurrency based on logical CPUs and free memory. */

import os from 'node:os'

const GIB = 1024 ** 3
const clamp = (value, min, max) => Math.max(min, Math.min(max, value))

/**
 * Choose root/subagent hydration concurrency.
 *
 * History translation and native event append are CPU-bound on Node's single
 * JS thread, while OpenCode HTTP fetches are I/O-bound. Concurrency therefore
 * uses only part of the logical CPUs, and is further reduced when free memory
 * headroom is low. An explicit environment override wins (bounded to 1..16).
 */
export function resolveImportConcurrency(env = process.env, {
  role = 'root',
  parallelism = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length,
  freeBytes = os.freemem(),
  totalBytes = os.totalmem(),
} = {}) {
  const override = Math.trunc(Number(env?.DSH_OPENCODE_NATIVE_IMPORT_CONCURRENCY))
  if (Number.isFinite(override) && override >= 1) return clamp(override, 1, 16)

  const cores = Math.max(1, Math.trunc(Number(parallelism) || 1))
  // Leave roughly half of the logical CPUs for DSH, UI and mirror writes.
  const cpuBudget = Math.max(1, Math.floor(cores / 2))
  // Keep a reserve for DSH itself and allocator/GC headroom.
  const reserve = Math.max(1.5 * GIB, Math.max(0, Number(totalBytes) || 0) * 0.15)
  const usable = Math.max(0, (Number(freeBytes) || 0) - reserve)
  const perTask = role === 'subagent' ? 0.25 * GIB : 0.75 * GIB
  const memoryBudget = Math.max(1, Math.floor(usable / perTask))
  const cap = 4
  return clamp(Math.min(cap, cpuBudget, memoryBudget), 1, 16)
}
