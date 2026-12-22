import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

test('Kubernetes 事件阈值、明细、查询失败与退出码一致', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-events-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const repo = path.resolve(import.meta.dirname, '../../../../..')
  const script = path.join(root, 'checks/kubernetes/check.sh')
  fs.mkdirSync(path.dirname(script), { recursive: true })
  fs.copyFileSync(path.join(repo, 'checks/kubernetes/check.sh'), script)
  fs.cpSync(path.join(repo, 'lib'), path.join(root, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(root, 'checks/kubernetes/clusters.conf'), 'lab-k3s\tLab\n')
  fs.writeFileSync(path.join(root, 'kubectl'), `#!/bin/sh
case "$*" in
  *" version "*) echo '"serverVersion": {'; echo '"gitVersion": "v1.30"' ;;
  *" get nodes "*) echo "node Ready" ;;
  *" get pods "*) echo "lab app 1/1 Running 0 2d" ;;
  *" get events "*)
    if [ "$COUNT" = error ]; then echo "private stderr" >&2; exit 1; fi
    awk -v n="$COUNT" 'BEGIN { for(i=0;i<n;i++) print "lab Warning",i }' ;;
esac
`, { mode: 0o755 })
  for (const [count, threshold, code] of [[0, 0, 0], [3, '', 0], [5, 5, 0], [6, 5, 1], [1, 0, 1], ['error', 5, 2], [0, '-1', 2]]) {
    const env = { PATH: root + ':' + process.env.PATH, EVENT_WARN_COUNT: String(threshold), COUNT: String(count) }
    const { status, stdout } = spawnSync(script, ['--format=jsonl', 'lab-k3s'], { env, encoding: 'utf8' })
    assert.equal(status, code, stdout)
    assert.doesNotMatch(stdout, /private stderr/)
    const events = stdout.trim().split('\n').map(JSON.parse)
    assert.equal(events.find(e => e.checkId === 'kubernetes.lab-k3s.events').status, ['ok','warn','fail'][code])
    assert.equal(events.filter(e => e.type === 'note' && e.message.includes('lab Warning')).length, code === 2 ? 0 : Math.min(count, 5))
    assert.equal(events.find(e => e.type === 'target_end').error, code === 2 ? 'collector_error' : null)
    assert.equal(events.at(-1).exitCode, code)
  }
})
