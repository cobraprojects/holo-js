import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build, type Plugin } from 'esbuild'
import type { BundleSources } from '@holo-js/core'
import type * as MailTemplatesModule from '@holo-js/mail/templates'
import type {
  AuthorizationDiscoveryModule,
  BroadcastDiscoveryModule,
  EventsDiscoveryModule,
  QueueDiscoveryModule,
} from './shared'
import {
  APP_CONFIG_FILE_NAMES,
  CLI_RUNTIME_ROOT,
  pathExists,
  toPosixPath,
} from './shared'

function createHoloPackageBundlerPlugin(projectRoot: string): Plugin {
  const projectRequire = createRequire(join(projectRoot, 'package.json'))
  const cliRequire = createRequire(import.meta.url)

  return {
    name: 'holo-package-bundler',
    setup(buildContext) {
      buildContext.onResolve({ filter: /^@holo-js\// }, ({ importer, path }) => {
        const importerRequire = importer ? createRequire(importer) : undefined
        const resolvers = [
          ...(importerRequire ? [importerRequire.resolve.bind(importerRequire)] : []),
          projectRequire.resolve.bind(projectRequire),
          cliRequire.resolve.bind(cliRequire),
        ]
        for (const resolvePackage of resolvers) {
          try {
            const resolved = resolvePackage(path)
            return {
              path: resolved.startsWith('file:') ? resolved : pathToFileURL(resolved).href,
              external: true,
            }
          } catch {
            continue
          }
        }

        const workspaceSpecifier = resolveWorkspacePackageImportSpecifier(path)
        if (workspaceSpecifier) {
          return {
            path: workspaceSpecifier,
            external: true,
          }
        }

        return undefined
      })
    },
  }
}

function resolveWorkspacePackageImportSpecifier(specifier: string): string | undefined {
  if (!specifier.startsWith('@holo-js/')) {
    return undefined
  }

  const [, packageName, ...subpathSegments] = specifier.split('/')
  if (!packageName) {
    return undefined
  }

  const subpath = subpathSegments.join('/')
  const candidateRoots = [
    resolve(import.meta.dirname, '../../', packageName),
    resolve(import.meta.dirname, '../../../', packageName),
  ]

  for (const candidateRoot of candidateRoots) {
    const candidatePath = join(candidateRoot, 'dist', subpath ? `${subpath}.mjs` : 'index.mjs')
    if (existsSync(candidatePath)) {
      return pathToFileURL(candidatePath).href
    }
  }

  return undefined
}

export function resolveProjectPackageImportSpecifier(
  projectRoot: string,
  specifier: string,
  resolveSpecifier?: (specifier: string) => string,
): string {
  try {
    const projectRequire = createRequire(join(projectRoot, 'package.json'))
    const resolved = (resolveSpecifier ?? projectRequire.resolve.bind(projectRequire))(specifier)
    return pathToFileURL(resolved).href
  } catch {
    return resolveWorkspacePackageImportSpecifier(specifier) ?? specifier
  }
}

export async function loadQueueDiscoveryModule(projectRoot: string): Promise<QueueDiscoveryModule> {
  return await import(resolveProjectPackageImportSpecifier(projectRoot, '@holo-js/queue')) as QueueDiscoveryModule
}

export async function loadEventsDiscoveryModule(projectRoot: string): Promise<EventsDiscoveryModule> {
  return await import(resolveProjectPackageImportSpecifier(projectRoot, '@holo-js/events')) as EventsDiscoveryModule
}

export async function loadBroadcastDiscoveryModule(projectRoot: string): Promise<BroadcastDiscoveryModule> {
  return await import(resolveProjectPackageImportSpecifier(projectRoot, '@holo-js/broadcast')) as BroadcastDiscoveryModule
}

export async function loadAuthorizationDiscoveryModule(projectRoot: string): Promise<AuthorizationDiscoveryModule> {
  return await import(resolveProjectPackageImportSpecifier(projectRoot, '@holo-js/authorization')) as AuthorizationDiscoveryModule
}

export async function loadMailTemplatesModule(projectRoot: string): Promise<typeof MailTemplatesModule> {
  return await import(resolveProjectPackageImportSpecifier(projectRoot, '@holo-js/mail/templates')) as typeof MailTemplatesModule
}

export async function resolveFirstExistingPath(
  projectRoot: string,
  fileNames: readonly string[],
): Promise<string | undefined> {
  for (const fileName of fileNames) {
    const candidate = join(projectRoot, fileName)
    if (await pathExists(candidate)) {
      return candidate
    }
  }

  return undefined
}

export async function isModulePackage(projectRoot: string): Promise<boolean> {
  const packageJsonPath = join(projectRoot, 'package.json')
  if (!(await pathExists(packageJsonPath))) {
    return false
  }

  try {
    const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8')) as { type?: unknown }
    return packageJson.type === 'module'
  } catch {
    return false
  }
}

type ProjectBundleOptions = {
  bundleDependencies?: boolean
  external?: readonly string[]
  pendingGeneratedSchemaPath?: string
}

export class PendingGeneratedSchemaError extends Error {
  constructor(entryPath: string) {
    super(`Cannot discover "${entryPath}" until migrations populate the Generated schema.`)
  }
}

export async function bundleProjectModule(
  projectRoot: string,
  entryPath: string,
  options: ProjectBundleOptions = {},
): Promise<{ path: string, sources: BundleSources, cleanup(): Promise<void> }> {
  const bundle = await bundleProjectModules(projectRoot, [entryPath], options)
  return { path: bundle.paths[0]!, sources: bundle.sources[0]!, cleanup: bundle.cleanup }
}

async function validateDeferredImports(sources: BundleSources, schemaImportPath: string): Promise<void> {
  const { default: ts } = await import('typescript')
  const sourceFile = ts.createSourceFile(sources.path, await readFile(sources.path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const imports = sourceFile.statements.filter((statement) => {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return false
    return statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
      && statement.moduleSpecifier.text !== schemaImportPath
  }).map(statement => statement.getText(sourceFile)).join('\n')
  if (!imports) return
  const path = join(dirname(sources.path), `${basename(sources.path, '.mjs')}.imports.mjs`)
  await writeFile(path, imports)
  await importBundledProjectModule({ ...sources, path })
}

export async function bundleProjectModules(
  projectRoot: string,
  entryPaths: readonly string[],
  options: ProjectBundleOptions = {},
): Promise<{ paths: readonly string[], sources: readonly BundleSources[], deferredPaths: ReadonlySet<string>, cleanup(): Promise<void> }> {
  if (entryPaths.length === 0) return { paths: [], sources: [], deferredPaths: new Set(), async cleanup() {} }
  const canonicalRoot = await realpath(projectRoot)
  const canonicalEntryPaths = canonicalRoot === projectRoot ? entryPaths : await Promise.all(entryPaths.map(path => realpath(path)))
  projectRoot = canonicalRoot
  const pendingGeneratedSchemaPath = options.pendingGeneratedSchemaPath
    ? await realpath(options.pendingGeneratedSchemaPath).catch(() => options.pendingGeneratedSchemaPath)
    : undefined
  const runtimeTempRoot = join(projectRoot, CLI_RUNTIME_ROOT)
  await mkdir(runtimeTempRoot, { recursive: true })
  const tempDir = await mkdtemp(join(runtimeTempRoot, 'bundle-'))
  const outdir = join(tempDir, 'out')
  const outputNames = entryPaths.map((entryPath, index) => `${index}/${basename(entryPath, extname(entryPath))}`)

  const cleanup = async () => {
    await rm(tempDir, { recursive: true, force: true })
  }

  try {
    const { bundleSourceInternals, packageSubpathResolutionInternals, projectTsconfigInternals, sourceModuleUrlInternals } = await import('@holo-js/core')
    const result = await projectTsconfigInternals.withLoaderTsconfig(projectRoot, tsconfigPath => build({
      absWorkingDir: projectRoot,
      bundle: true,
      entryPoints: canonicalEntryPaths.map((entryPath, index) => ({ in: entryPath, out: outputNames[index]! })),
      outdir,
      outExtension: { '.js': '.mjs' },
      format: 'esm',
      logLevel: 'silent',
      packages: options.bundleDependencies ? 'bundle' : 'external',
      platform: 'node',
      target: 'node22',
      tsconfig: tsconfigPath,
      sourcemap: false,
      metafile: true,
      plugins: [
        sourceModuleUrlInternals.createSourceModuleUrlPlugin(),
        createHoloPackageBundlerPlugin(projectRoot),
        ...(options.bundleDependencies ? [] : [packageSubpathResolutionInternals.createPackageSubpathResolutionPlugin()]),
      ],
      external: [...(options.external ?? []), ...(pendingGeneratedSchemaPath ? [pendingGeneratedSchemaPath] : [])],
    }))

    const paths = outputNames.map(name => join(outdir, `${name}.mjs`))
    const sources = paths.map((path, index) => bundleSourceInternals.collectBundleSources(projectRoot, result.metafile, path, canonicalEntryPaths[index]))
    const deferredPaths = new Set<string>()
    if (pendingGeneratedSchemaPath) {
      for (const [index, entryPath] of entryPaths.entries()) {
        const schemaImport = result.metafile.outputs[toPosixPath(relative(projectRoot, paths[index]!))]?.imports.find(
          entry => entry.external && resolve(outdir, entry.path) === pendingGeneratedSchemaPath,
        )
        if (!schemaImport) continue
        await validateDeferredImports(sources[index]!, schemaImport.path)
        deferredPaths.add(entryPath)
      }
    }
    return { paths, sources, deferredPaths, cleanup }
  } catch (error) {
    await cleanup()

    if (error && typeof error === 'object' && Array.isArray((error as { errors?: unknown[] }).errors)) {
      const message = (error as {
        errors: Array<{ text?: unknown, message?: unknown }>
      }).errors
        .map(entry => {
          if (typeof entry.text === 'string' && entry.text.trim()) {
            return entry.text
          }

          if (typeof entry.message === 'string' && entry.message.trim()) {
            return entry.message
          }

          return 'Unknown build error.'
        })
        .join('\n')

      throw new Error(message, { cause: error })
    }

    if (error instanceof Error && error.message) {
      throw error
    }

    throw new Error(`Failed to load ${entryPaths.join(', ')}.`, { cause: error })
  }
}

export interface ProjectModuleBatch {
  bundle(entryPaths: readonly string[]): Promise<void>
  import(entryPath: string): Promise<unknown>
  cleanup(): Promise<void>
}

export function createProjectModuleBatch(projectRoot: string, pendingGeneratedSchemaPath?: string): ProjectModuleBatch {
  const bundledSources = new Map<string, BundleSources>()
  const deferredPaths = new Set<string>()
  const cleanups: Array<() => Promise<void>> = []

  return {
    async bundle(entryPaths) {
      const bundle = await bundleProjectModules(projectRoot, entryPaths, { pendingGeneratedSchemaPath })
      for (const path of bundle.deferredPaths) deferredPaths.add(path)
      cleanups.push(bundle.cleanup)
      entryPaths.forEach((entryPath, index) => bundledSources.set(entryPath, bundle.sources[index]!))
    },
    async import(entryPath) {
      if (deferredPaths.has(entryPath)) throw new PendingGeneratedSchemaError(entryPath)
      const sources = bundledSources.get(entryPath)
      if (!sources) throw new Error(`${entryPath} was not bundled.`)
      return await importBundledProjectModule(sources)
    },
    async cleanup() {
      await Promise.all(cleanups.splice(0).map(cleanup => cleanup()))
    },
  }
}

export async function importProjectModule(projectRoot: string, entryPath: string): Promise<unknown> {
  const bundled = await bundleProjectModule(projectRoot, entryPath)

  try {
    return await importBundledProjectModule(bundled.sources)
  } finally {
    await bundled.cleanup()
  }
}

export async function importBundledProjectModule(sources: BundleSources, query?: string): Promise<unknown> {
  const { bundleSourceInternals } = await import('@holo-js/core')
  return await bundleSourceInternals.importBundle(sources, url => import(url), query)
}

export async function findProjectRoot(startDir: string): Promise<string> {
  let current = resolve(startDir)
  let fallbackRoot: string | undefined

  while (true) {
    if (await resolveFirstExistingPath(current, APP_CONFIG_FILE_NAMES)) {
      return current
    }

    if (
      !fallbackRoot
      && (
        await pathExists(join(current, 'package.json'))
        || await pathExists(join(current, 'nuxt.config.ts'))
        || await pathExists(join(current, 'nuxt.config.js'))
        || await pathExists(join(current, 'bun.lock'))
      )
    ) {
      fallbackRoot = current
    }

    const parent = dirname(current)
    if (parent === current) {
      return fallbackRoot ?? resolve(startDir)
    }

    current = parent
  }
}

export async function readTextFile(path: string): Promise<string | undefined> {
  if (!(await pathExists(path))) {
    return undefined
  }

  return readFile(path, 'utf8')
}

