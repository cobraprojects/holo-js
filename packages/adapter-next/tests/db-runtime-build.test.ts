import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { nextBin, nextEnv } from './support/next-first-visit-app'
import { startNext } from './support/start-next'

it.each([false, true])('resolves the DB constructor in a production Webpack route (alias enabled: %s)', async (aliased) => {
  const root = await mkdtemp(join(tmpdir(), 'holo-next-db-'))
  try {
    await symlink(resolve(import.meta.dirname, '../../../apps/blog-next/node_modules'), join(root, 'node_modules'), 'dir')
    await writeFile(join(root, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
    const runtimePath = createRequire(join(root, 'package.json')).resolve('@holo-js/db')
    if (aliased) await writeFile(join(root, 'aliased-db.mjs'), `export * from ${JSON.stringify(runtimePath)}
export class ModelQueryBuilder { static aliased = true }`)
    await writeFile(join(root, 'next.config.mjs'), `import { withHolo } from '@holo-js/adapter-next/config'
export default withHolo({
  experimental: { cpus: 2 },
  webpack(config) {
    if (${aliased}) config.resolve.alias['@holo-js/db$'] = ${JSON.stringify(join(root, 'aliased-db.mjs'))}
    return config
  },
})`)
    await mkdir(join(root, 'app/probe'), { recursive: true })
    await writeFile(join(root, 'app/probe/route.js'), `
import { ModelQueryBuilder } from '@holo-js/db'
import { createRequire } from 'node:module'
import { join } from 'node:path'
export async function GET() {
  const runtime = createRequire(join(process.cwd(), 'package.json'))(process.env.HOLO_PROBE_DB)
  return Response.json({ sameConstructor: ModelQueryBuilder === runtime.ModelQueryBuilder, aliased: ModelQueryBuilder.aliased === true })
}
`)
    await promisify(execFile)(process.execPath, [nextBin, 'build', '--webpack'], { cwd: root, env: nextEnv, timeout: 120_000 })
    const next = await startNext(root, { ...nextEnv, HOLO_PROBE_DB: runtimePath })
    try {
      const response = await fetch(`${next.baseUrl}/probe`)
      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual({ sameConstructor: !aliased, aliased })
    } finally {
      await next.stop()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 150_000)
