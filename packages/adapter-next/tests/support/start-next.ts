import { spawn } from 'node:child_process'
import { nextBin, nextEnv } from './next-first-visit-app'

export async function startNext(root: string, env: NodeJS.ProcessEnv = nextEnv): Promise<{ readonly baseUrl: string, stop(): Promise<void> }> {
  const server = spawn(process.execPath, [nextBin, 'start', '--hostname', '127.0.0.1', '--port', '0'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const baseUrl = await new Promise<string>((ready, reject) => {
    let output = ''
    const inspect = (chunk: Buffer) => {
      output += chunk.toString()
      const url = /Local:\s+(http:\/\/127\.0\.0\.1:\d+)\r?\n/.exec(output)?.[1]
      if (url) ready(url)
    }
    server.stdout.on('data', inspect)
    server.stderr.on('data', inspect)
    server.once('error', reject)
    server.once('exit', () => reject(new Error(`Next exited before readiness: ${output}`)))
  })
  return {
    baseUrl,
    async stop() {
      if (server.exitCode !== null || server.signalCode !== null) return
      const closed = new Promise<void>(done => server.once('exit', () => done()))
      server.kill('SIGTERM')
      await closed
    },
  }
}
