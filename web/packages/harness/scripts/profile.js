import fs from 'node:fs'
import path from 'node:path'

export const PACKAGE_NAME = 'dsh-homelab-inspector'

/** The shipped web profile stack plus this package as a standard bundle layer. */
export const PROFILE_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', PACKAGE_NAME]

/**
 * Materialize the local `web` profile as a standard DSH profile directory:
 * `package.json` declares the ordered bundle list and a `link:` dependency on
 * this package, and `node_modules/dsh-homelab-inspector` is a symlink to the
 * package root so bundle and plugin resolution share one copy. The caller writes
 * `cordis.patch.yml` as the profile's own override layer.
 */
export function prepareProfile({ dshHome, packageRoot, patchSource }) {
  const profileDir = path.join(dshHome, 'profiles/web')
  const modules = path.join(profileDir, 'node_modules')
  fs.mkdirSync(modules, { recursive: true })
  const target = path.join(modules, PACKAGE_NAME)
  try {
    fs.rmSync(target, { recursive: true, force: true })
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  fs.symlinkSync(packageRoot, target, 'dir')

  const manifest = {
    name: 'nestwatch-harness-profile',
    private: true,
    dependencies: { [PACKAGE_NAME]: `link:${packageRoot}` },
    dsh: { profile: { bundles: PROFILE_BUNDLES } }
  }
  fs.writeFileSync(path.join(profileDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), patchSource)
}
