import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeConfigCache } from '@holo-js/config'
import {
  bundleProjectModule,
  loadProjectConfig,
  loadGeneratedProjectRegistry,
  prepareProjectDiscovery,
  resolveGeneratedSchemaPath,
} from './project'
import { prepareNuxtTsconfigSnapshot } from './project-prepare'
import { GENERATED_SCHEMA_RUNTIME_PATH } from './project/shared'
import { errorMessage } from './error-message'
import { isSchemaChangingKind } from './runtime-kinds'
import { RUNTIME_FAILURE_FD } from './runtime-failure'
import { loadProjectPluginMigrationPublishers } from './project/plugins'
import type { BundledRuntimeEntry, RuntimeCommandKind, RuntimeEnvironment, RuntimeSpawnResult, ProjectRuntimeInitializationOptions } from './cli-types'
import type { HoloRuntime } from '@holo-js/core'

const runtimeImportMeta = import.meta as ImportMeta & {
  resolve?: (specifier: string) => string
}

export function resolveConfigModuleUrl(
  /* v8 ignore next */
  runtimeResolve: ((specifier: string) => string) | undefined = runtimeImportMeta.resolve?.bind(runtimeImportMeta),
): string {
  if (typeof runtimeResolve === 'function') {
    const resolved = runtimeResolve('@holo-js/config')

    if (resolved.startsWith('file://')) {
      const resolvedPath = fileURLToPath(resolved)
      const normalized = resolvedPath.replace(/\\/g, '/')
      if (normalized.endsWith('/src/index.ts') || normalized.endsWith('/src/index.mts') || normalized.endsWith('/src/index.js') || normalized.endsWith('/src/index.mjs')) {
        return pathToFileURL(resolve(dirname(dirname(resolvedPath)), 'dist/index.mjs')).href
      }
    }

    return resolved
  }

  return pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), '../node_modules/@holo-js/config/dist/index.mjs')).href
}

export async function initializeProjectRuntime(
  projectRoot: string,
  options: ProjectRuntimeInitializationOptions = {},
): Promise<HoloRuntime> {
  await prepareNuxtTsconfigSnapshot(projectRoot)
  const { initializeHolo } = await import('@holo-js/core')
  return initializeHolo(projectRoot, options)
}

export async function cacheProjectConfig(
  projectRoot: string,
  cacheWriter: typeof writeConfigCache = writeConfigCache,
): Promise<string> {
  try {
    return await cacheWriter(projectRoot, { processEnv: process.env })
  } catch (error) {
    throw new Error(error instanceof Error && error.message ? error.message : 'Failed to cache config.', { cause: error })
  }
}

/* v8 ignore start */
type RuntimeBundle = Awaited<ReturnType<typeof bundleProjectModule>>

async function bundleRuntimeEntries(projectRoot: string, entries: readonly string[], bundled: RuntimeBundle[]): Promise<BundledRuntimeEntry[]> {
  const bundledEntries: BundledRuntimeEntry[] = []
  for (const entry of entries) {
    const bundle = await bundleProjectModule(projectRoot, resolve(projectRoot, entry), { external: ['@holo-js/db'] })
    bundled.push(bundle)
    bundledEntries.push({ sourcePath: entry, path: bundle.path, importers: bundle.sources.importers })
  }
  return bundledEntries
}

export async function getRuntimeEnvironment(projectRoot: string, kind: RuntimeCommandKind): Promise<RuntimeEnvironment> {
  let project = await loadProjectConfig(projectRoot, { required: true })
  if (kind !== 'generate-schema' && !await loadGeneratedProjectRegistry(projectRoot)) {
    await prepareProjectDiscovery(projectRoot, project.config)
    project = await loadProjectConfig(projectRoot, { required: true })
  }
  const sources = kind === 'generate-schema'
    ? { models: [], migrations: [], seeders: [] }
    : project.config
  const bundled: RuntimeBundle[] = []
  const cleanup = async () => {
    await Promise.all(bundled.map(entry => entry.cleanup()))
  }

  try {
    return {
      project,
      bundledModels: await bundleRuntimeEntries(projectRoot, kind === 'prune' || kind === 'media:regenerate' ? sources.models : [], bundled),
      bundledMigrations: await bundleRuntimeEntries(projectRoot, isSchemaChangingKind(kind) ? sources.migrations : [], bundled),
      bundledSeeders: await bundleRuntimeEntries(projectRoot, kind === 'seed' ? sources.seeders : [], bundled),
      cleanup,
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}
/* v8 ignore stop */

export function resolveRuntimeWorkerPath(): string {
  const runtimePath = fileURLToPath(import.meta.url)
  return runtimePath.endsWith('/src/runtime.ts')
    ? resolve(dirname(runtimePath), 'runtime-worker.ts')
    : resolve(dirname(runtimePath), 'runtime-worker.mjs')
}

function supportsNodeTypeStripping(version = process.versions.node): boolean {
  const [major = '0', minor = '0'] = version.split('.')
  const majorVersion = Number.parseInt(major, 10)
  const minorVersion = Number.parseInt(minor, 10)

  return majorVersion > 22 || (majorVersion === 22 && minorVersion >= 6)
}

function resolveCompiledRuntimeWorkerPath(workerPath: string): string {
  return resolve(dirname(workerPath), '../dist/runtime-worker.mjs')
}

export function createRuntimeInvocation(workerPath = resolveRuntimeWorkerPath()): { command: string, args: string[] } {
  if (workerPath.endsWith('.ts')) {
    return {
      command: process.execPath,
      args: supportsNodeTypeStripping()
        ? ['--experimental-strip-types', workerPath]
        : [resolveCompiledRuntimeWorkerPath(workerPath)],
    }
  }

  return {
    command: process.execPath,
    args: [workerPath],
  }
}

export function runRuntimeInvocation(
  command: string,
  args: string[],
  options: { cwd: string, env: NodeJS.ProcessEnv, input?: string, onStderr?: (chunk: string) => void },
): Promise<RuntimeSpawnResult> {
  return new Promise(resolveInvocation => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let failure = ''
    let error: Error | null = null

    child.stdin.on('error', stdinError => {
      if ((stdinError as NodeJS.ErrnoException).code !== 'EPIPE') error = stdinError
    })
    child.stdin.end(options.input)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
      options.onStderr?.(chunk)
    })
    const failureChannel = child.stdio[RUNTIME_FAILURE_FD]
    if (failureChannel instanceof Readable) {
      failureChannel.setEncoding('utf8')
      failureChannel.on('data', (chunk: string) => {
        failure += chunk
      })
    }
    child.on('error', spawnError => {
      error = spawnError
    })
    child.on('close', status => {
      resolveInvocation({
        status,
        error,
        stdout,
        stderr,
        failure,
      })
    })
  })
}

export function getRuntimeFailureMessage(kind: string, result: RuntimeSpawnResult): string {
  const failure = result.failure?.trim()
  if (failure) {
    return failure
  }

  const stderr = result.stderr?.trim()
  if (stderr) {
    return formatRuntimeFailureText(stderr)
  }

  const stdout = result.stdout?.trim()
  if (stdout) {
    return formatRuntimeFailureText(stdout)
  }

  const errorCode = result.error && 'code' in result.error ? result.error.code : undefined
  if (typeof errorCode === 'string' && errorCode.length > 0) {
    return `Failed to launch runtime command "${kind}": ${errorCode}.`
  }

  return `Runtime command "${kind}" failed.`
}

const RUNTIME_ERROR_PREFIX = /^(?:[A-Za-z][\w.]*Error|Error)(?: \[[A-Z_]+\])?:\s+/

function stripRuntimeErrorPrefix(line: string): string {
  return line.replace(RUNTIME_ERROR_PREFIX, '')
}

function formatRuntimeFailureText(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)

  const errorLine = lines.find(line => RUNTIME_ERROR_PREFIX.test(line))
  if (errorLine) {
    return stripRuntimeErrorPrefix(errorLine)
  }

  return lines[0] ?? text.trim()
}

/* v8 ignore start */
async function refreshDiscoveryAfterFailedRun(
  projectRoot: string,
  config: RuntimeEnvironment['project']['config'],
  failure: Error,
): Promise<void> {
  try {
    await prepareProjectDiscovery(projectRoot, config)
  } catch (error) {
    throw new Error(`${failure.message}\nUnable to refresh generated types after the failed run: ${errorMessage(error)}`, { cause: error })
  }
}

function toRuntimeModuleEntry(entry: BundledRuntimeEntry): { readonly sourcePath: string, readonly url: string, readonly importers: Readonly<Record<string, string>> } {
  return { sourcePath: entry.sourcePath, url: pathToFileURL(entry.path).href, importers: entry.importers }
}

export async function withRuntimeEnvironment<T>(
  projectRoot: string,
  kind: RuntimeCommandKind,
  options: Record<string, unknown>,
  callback: (stdout: string) => Promise<T>,
): Promise<T> {
  if (kind === 'seed' || kind === 'media:regenerate') {
    await withRuntimeEnvironment(projectRoot, 'generate-schema', {}, async () => undefined).catch((error: unknown) => {
      process.stderr.write(`[Holo CLI] Continuing with the existing Generated schema. ${errorMessage(error)}\n`)
    })
  }
  if (isSchemaChangingKind(kind) || kind === 'seed' || kind === 'media:regenerate') {
    const project = await loadProjectConfig(projectRoot, { required: true })
    await prepareProjectDiscovery(projectRoot, project.config)
  }

  const environment = await getRuntimeEnvironment(projectRoot, kind)

  try {
    const migrationPublishers = isSchemaChangingKind(kind)
      ? await loadProjectPluginMigrationPublishers(projectRoot)
      : []
    const runtimePayload = JSON.stringify({
      kind,
      projectRoot,
      runtimeConfig: {
        db: environment.project.config.database,
      },
      models: environment.bundledModels.map(toRuntimeModuleEntry),
      migrations: environment.bundledMigrations.map(toRuntimeModuleEntry),
      migrationPublishers: migrationPublishers.map(entry => ({
        packageName: entry.packageName,
        url: pathToFileURL(entry.path).href,
      })),
      seeders: environment.bundledSeeders.map(toRuntimeModuleEntry),
      generatedSchemaOutputPath: resolveGeneratedSchemaPath(projectRoot, environment.project.config),
      generatedSchemaRuntimeOutputPath: resolve(projectRoot, GENERATED_SCHEMA_RUNTIME_PATH),
      options,
    })
    const runtime = createRuntimeInvocation()
    const result = await runRuntimeInvocation(runtime.command, runtime.args, {
      cwd: projectRoot,
      env: process.env,
      input: runtimePayload,
      onStderr: chunk => process.stderr.write(chunk),
    })

    if (result.status !== 0 || result.error) {
      const failure = new Error(getRuntimeFailureMessage(kind, result))
      if (isSchemaChangingKind(kind)) {
        await refreshDiscoveryAfterFailedRun(projectRoot, environment.project.config, failure)
      }
      throw failure
    }

    const output = await callback((result.stdout ?? '').trim())

    if (isSchemaChangingKind(kind)) {
      await prepareProjectDiscovery(projectRoot, environment.project.config)
    }

    return output
  } finally {
    await environment.cleanup()
  }
}
/* v8 ignore stop */
