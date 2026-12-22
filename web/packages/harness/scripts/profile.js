import fs from 'node:fs'
import path from 'node:path'

/** The shipped web profile stack plus this package as a standard bundle layer. */
export const PROFILE_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@homelab/harness']

/**
 * Materialize the local `web` profile as a standard DSH profile directory:
 * `package.json` declares the ordered bundle list and a `link:` dependency on
 * this package, and `node_modules/@homelab/harness` is a symlink to the package
 * root so bundle and plugin resolution share one copy. The caller writes
 * `cordis.patch.yml` as the profile's own override layer.
 */
export function prepareProfile({ dshHome, packageRoot, patchSource }) {
  const profileDir = path.join(dshHome, 'profiles/web')
  fs.mkdirSync(profileDir, { recursive: true })

  const scope = path.join(profileDir, 'node_modules/@homelab')
  fs.mkdirSync(scope, { recursive: true })
  const target = path.join(scope, 'harness')
  try {
    fs.rmSync(target, { recursive: true, force: true })
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  fs.symlinkSync(packageRoot, target, 'dir')

  const manifest = {
    name: 'nestwatch-harness-profile',
    private: true,
    dependencies: { '@homelab/harness': `link:${packageRoot}` },
    dsh: { profile: { bundles: PROFILE_BUNDLES } }
  }
  fs.writeFileSync(path.join(profileDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), patchSource)
}
