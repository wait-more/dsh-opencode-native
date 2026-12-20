/* Distinguish a temporary plugin disable from an actual bundle uninstall. */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * @returns {'temporary-disable'|'maybe-uninstall'|'uninstall'|'unknown'}
 * - selected bundle (row disabled): temporary-disable → hide mirrors
 * - installed but not selected: may be removeBundle (removal follows disposal)
 *   or setBundleEnabled(false); wait for the bundle to disappear
 * - missing package: uninstall
 */
export async function classifyBundleUnload(pluginManager, packageName = 'dsh-opencode-native') {
  if (!pluginManager || typeof pluginManager.listBundles !== 'function') return 'unknown'
  try {
    const bundles = await pluginManager.listBundles({ names: [packageName] })
    const info = Array.isArray(bundles) ? bundles.find((bundle) => bundle && bundle.name === packageName) : null
    if (!info || info.installed === false || info.availability === 'missing') return 'uninstall'
    if (info.enabled === true) return 'temporary-disable'
    return 'maybe-uninstall'
  } catch {
    return 'unknown'
  }
}

/** After a bundle-level disable/disposal, see whether the package is actually removed. */
export async function waitForBundleRemoval(pluginManager, packageName = 'dsh-opencode-native', { attempts = 240, intervalMs = 250 } = {}) {
  if (!pluginManager || typeof pluginManager.listBundles !== 'function') return false
  for (let i = 0; i < attempts; i += 1) {
    await sleep(intervalMs)
    try {
      const bundles = await pluginManager.listBundles({ names: [packageName] })
      const info = Array.isArray(bundles) ? bundles.find((bundle) => bundle && bundle.name === packageName) : null
      if (!info || info.installed === false || info.availability === 'missing') return true
    } catch {
      // A transient profile write during removal is not proof of removal.
    }
  }
  return false
}
