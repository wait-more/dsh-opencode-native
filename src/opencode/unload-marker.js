/* Persistent record that a dispose classified as 'maybe-uninstall' started the
 * deferred bundle-removal confirmation.
 *
 * DSH disposes a removed bundle before pnpm deletes its package, so an
 * uninstall can only be confirmed while the host is alive. If the host exits
 * before the confirmation completes, the plugin never runs again; this marker
 * (inside the plugin state directory that survived the interrupted cleanup)
 * keeps the in-flight uninstall diagnosable. It is cleared when the cleanup
 * completes, when the wait window proves this was only a disable, or when the
 * bundle is seen loading again (a reinstall makes the intent void). */

import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dataDir } from './session-map.js'

const MARKER_FILE = 'pending-uninstall.json'

export function uninstallMarkerPath(env = process.env) {
  return join(dataDir(env), MARKER_FILE)
}

export async function writeUninstallMarker(env = process.env) {
  const path = uninstallMarkerPath(env)
  await mkdir(dataDir(env), { recursive: true })
  await writeFile(path, JSON.stringify({ version: 1, package: 'dsh-opencode-native', startedAt: Date.now() }, null, 2) + '\n')
  return path
}

export async function readUninstallMarker(env = process.env) {
  try {
    const raw = JSON.parse(await readFile(uninstallMarkerPath(env), 'utf8'))
    return raw !== null && typeof raw === 'object' ? raw : null
  } catch {
    return null
  }
}

export async function clearUninstallMarker(env = process.env) {
  try {
    await unlink(uninstallMarkerPath(env))
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error
  }
}