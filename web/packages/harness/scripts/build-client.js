import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { wrapClientBundle } from './bundle-wrapper.js'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const demoMode = process.env.NESTWATCH_UI_DEMO === '1'
const demoScenario = process.env.NESTWATCH_UI_DEMO_SCENARIO || 'default'
const demoData = demoMode
  ? (await import('../src/client/demo-fixture.js')).demoFixtureForScenario(demoScenario)
  : null

const result = await build({
  entryPoints: [path.join(root, 'src/client/main.jsx')],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: ['chrome110', 'safari16'],
  external: ['react'],
  loader: { '.css': 'text' },
  define: {
    __NESTWATCH_DEMO_MODE__: JSON.stringify(demoMode),
    __NESTWATCH_DEMO_DATA__: JSON.stringify(demoData)
  },
  treeShaking: true,
  minify: !demoMode,
  legalComments: 'none'
})

const output = wrapClientBundle(result.outputFiles[0].text)

fs.mkdirSync(path.join(root, 'lib'), { recursive: true })
fs.writeFileSync(path.join(root, 'lib/client.js'), output)
