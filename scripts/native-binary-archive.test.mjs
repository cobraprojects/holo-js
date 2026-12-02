import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'

const execFileAsync = promisify(execFile)
const require = createRequire(import.meta.url)
const cli = require.resolve('@mapbox/node-pre-gyp/bin/node-pre-gyp')

async function fixture(context) {
  const directory = await mkdtemp(join(tmpdir(), 'holo native archive-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'package.json'), JSON.stringify({
    name: 'native-archive-fixture',
    version: '1.0.0',
    main: 'index.js',
    binary: {
      module_name: 'sample',
      module_path: 'binding',
      package_name: 'sample.tar.gz',
      host: 'https://example.invalid/',
    },
  }))
  return directory
}

function run(directory, command, mirror) {
  return execFileAsync(process.execPath, [cli, command, '--fallback-to-build=false'], {
    cwd: directory,
    env: {
      ...process.env,
      HTTP_PROXY: '',
      http_proxy: '',
      npm_config_proxy: '',
      npm_config_sample_binary_host_mirror: mirror,
    },
    timeout: 15_000,
  })
}

test('packages the complete native binary directory into an archive', async (context) => {
  const directory = await fixture(context)
  await mkdir(join(directory, 'binding', 'nested'), { recursive: true })
  await writeFile(join(directory, 'binding', 'sample.node'), 'native binary fixture')
  await writeFile(join(directory, 'binding', 'nested', 'data.txt'), 'supporting data')

  await run(directory, 'package')

  const destination = join(directory, 'extracted')
  await mkdir(destination)
  await execFileAsync('tar', ['-xzf', join(directory, 'build', 'stage', 'sample.tar.gz'), '-C', destination])
  assert.equal(await readFile(join(destination, 'binding', 'sample.node'), 'utf8'), 'native binary fixture')
  assert.equal(await readFile(join(destination, 'binding', 'nested', 'data.txt'), 'utf8'), 'supporting data')
})

for (const source of ['local', 'http']) {
  test(`installs a native binary from a ${source} archive`, async (context) => {
    const directory = await fixture(context)
    await mkdir(join(directory, 'source', 'binding'), { recursive: true })
    await writeFile(join(directory, 'source', 'binding', 'sample.node'), 'native binary fixture')
    await execFileAsync('tar', ['-czf', join(directory, 'sample.tar.gz'), '-C', join(directory, 'source'), 'binding'])
    let mirror = pathToFileURL(`${directory}/`).href
    if (source === 'http') {
      const archive = await readFile(join(directory, 'sample.tar.gz'))
      const server = createServer((_request, response) => response.end(archive))
      context.after(() => new Promise(resolve => server.close(resolve)))
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      mirror = `http://127.0.0.1:${server.address().port}/`
    }

    await run(directory, 'install', mirror)

    assert.equal(await readFile(join(directory, 'binding', 'sample.node'), 'utf8'), 'native binary fixture')
  })
}

test('reports an invalid local archive as a failed installation', async (context) => {
  const directory = await fixture(context)
  await writeFile(join(directory, 'sample.tar.gz'), 'invalid archive')

  await assert.rejects(run(directory, 'install', pathToFileURL(`${directory}/`).href), error => {
    assert.equal(error.code, 1)
    assert.match(error.stderr, /TAR_BAD_ARCHIVE/)
    return true
  })
})
