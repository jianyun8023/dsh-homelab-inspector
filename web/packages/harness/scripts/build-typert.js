import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WorkspaceTypertGenerator } from '@deepseek-ai/dsh-typert-generator'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const workspaceRoot = path.resolve(packageRoot, '../..')
const [artifact] = new WorkspaceTypertGenerator(workspaceRoot).generate(['dsh-homelab-inspector'], ['host'])

if (!artifact || artifact.face !== 'host' || !artifact.remote) {
  throw new Error('Typert generator did not emit the Homelab Host Remote contract')
}

const output = path.join(packageRoot, 'lib')
fs.mkdirSync(output, { recursive: true })
fs.writeFileSync(path.join(output, 'typert.host.js'), artifact.js)
fs.writeFileSync(path.join(output, 'typert.host.d.ts'), artifact.dts)
fs.writeFileSync(path.join(output, 'typert.remote-client.js'), artifact.remote.js)
fs.writeFileSync(path.join(output, 'typert.remote-client.d.ts'), artifact.remote.dts)
fs.writeFileSync(path.join(output, 'typert.remote-client.d.ts.map'), artifact.remote.dtsMap)
