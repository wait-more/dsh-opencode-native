/* Serialize session-map read/modify/write sections across root and child importers.
 *
 * Keep this a plain mutex: implicit AsyncLocalStorage reentrancy was unsafe in
 * the DSH host, where concurrent import tasks could inherit the token and skip
 * waiting, then overwrite each other's mapping updates. The one intentional
 * nested caller (mirror worker's new-root import while holding the tick lock)
 * passes the explicit `mapLockHeld` option instead.
 */

let tail = Promise.resolve()

export async function withSessionMapLock(work) {
  const previous = tail
  let release
  tail = new Promise((resolve) => { release = resolve })
  await previous
  try {
    return await work()
  } finally {
    release()
  }
}
