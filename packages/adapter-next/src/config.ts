import { assertRealtimeDefinitionTree, resolveRealtimeDefinitionDirectories } from '@holo-js/adapter-shared/realtime-directories'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { holoPanelsStylesheetDefines } from './panels-stylesheets'

const HOLO_SERVER_EXTERNAL_PACKAGES = [
  '@holo-js/core',
  '@holo-js/db',
  '@holo-js/config',
  'esbuild',
]

const HOLO_OPTIONAL_SERVER_EXTERNAL_PACKAGES = [
  '@holo-js/auth-clerk',
  '@holo-js/auth-social',
  '@holo-js/auth-social-apple',
  '@holo-js/auth-social-discord',
  '@holo-js/auth-social-facebook',
  '@holo-js/auth-social-github',
  '@holo-js/auth-social-google',
  '@holo-js/auth-social-linkedin',
  '@holo-js/auth-workos',
  '@holo-js/authorization',
  '@holo-js/broadcast',
  '@holo-js/cache',
  '@holo-js/cache-db',
  '@holo-js/cache-redis',
  '@holo-js/events',
  '@holo-js/forms',
  '@holo-js/mail',
  '@holo-js/notifications',
  '@holo-js/queue',
  '@holo-js/queue-db',
  '@holo-js/queue-redis',
  '@holo-js/realtime',
  '@holo-js/security',
  '@holo-js/session',
  '@holo-js/storage',
  '@holo-js/storage-s3',
  '@holo-js/validation',
] as const

const HOLO_TRANSPILED_PACKAGES = [
  '@holo-js/adapter-next',
  '@holo-js/auth',
] as const
const HOLO_TRANSPILED_PACKAGE_SET = new Set<string>(HOLO_TRANSPILED_PACKAGES)
const NEXT_AUTH_INTERRUPTS_ENV = '__NEXT_EXPERIMENTAL_AUTH_INTERRUPTS'
const CORE_RUNTIME_CHUNK_PATH = /packages[\\/]core[\\/]dist[\\/].+\.mjs$/
const OPTIONAL_RUNTIME_IMPORT_ISSUE = /Module not found: Can't resolve (?:'@holo-js\/storage-s3'|<dynamic>)/
const HOLO_RUNTIME_FILESYSTEM_PATH = /(?:packages|node_modules[\\/]@holo-js)[\\/](?:core|kernel|media)[\\/]dist[\\/].+\.mjs$/
const USE_SERVER_DIRECTIVE = /['"]use server['"]/
const DYNAMIC_FILESYSTEM_ACCESS_ISSUE = /Dynamic filesystem access causes tracing of the whole project/

type PackageDependencyField = 'dependencies' | 'devDependencies' | 'optionalDependencies' | 'peerDependencies'
type PackageDependencyMap = Readonly<Record<string, string>>
type PackageManifest = Partial<Record<PackageDependencyField, PackageDependencyMap>>

const PACKAGE_DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const satisfies readonly PackageDependencyField[]

interface TurbopackIgnoreIssueRule {
  readonly path: string | RegExp
  readonly title?: string | RegExp
}

interface TurbopackConfig {
  readonly root?: string
  readonly ignoreIssue?: readonly TurbopackIgnoreIssueRule[]
  readonly rules?: Record<string, unknown>
  readonly [key: string]: unknown
}

interface NextConfig {
  readonly serverExternalPackages?: string[]
  readonly transpilePackages?: string[]
  readonly outputFileTracingExcludes?: Record<string, string[]>
  readonly outputFileTracingRoot?: string
  readonly experimental?: Record<string, unknown>
  readonly pageExtensions?: readonly string[]
  readonly turbopack?: TurbopackConfig
  readonly basePath?: string
  readonly compiler?: { readonly define?: Record<string, string | number | boolean>, readonly [key: string]: unknown }
  readonly rewrites?: () => Promise<unknown>
  readonly webpack?: (config: WebpackConfig, context: WebpackConfigContext) => WebpackConfig
  readonly [key: string]: unknown
}

interface HoloPanelsRouteManifest {
  readonly routes: readonly {
    readonly domain: string | null
    readonly panelId: string
    readonly source: string
  }[]
  readonly version: 1
}

interface NextRewrite {
  readonly destination: string
  readonly has?: readonly { readonly type: 'host', readonly value: string }[]
  readonly source: string
}

const PANEL_ID = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u
const PANEL_ROUTE = /^\/(?:[a-z0-9._~-]+|:[a-z][a-z0-9_]*)(?:\/(?:[a-z0-9._~-]+|:[a-z][a-z0-9_]*))*$/u
const PANEL_DOMAIN = /^(?:[a-z0-9-]+|\{tenant(?::[a-z][a-z0-9_]*)?\})(?:\.(?:[a-z0-9-]+|\{tenant(?::[a-z][a-z0-9_]*)?\}))+$/u

function panelDomainPattern(domain: string): string {
  return domain.split('.').map(segment => segment.startsWith('{tenant') ? '(?<tenant>[^.]+)' : segment.replaceAll('-', '\\-')).join('\\.')
}

function holoPanelsRewrites(): readonly NextRewrite[] {
  let value: unknown
  try {
    value = JSON.parse(readFileSync(join(process.cwd(), '.holo-js/generated/panels/panel-routes.json'), 'utf8'))
  } catch {
    return []
  }
  if (!value || typeof value !== 'object' || Reflect.get(value, 'version') !== 1 || !Array.isArray(Reflect.get(value, 'routes'))) return []
  const manifest = value as HoloPanelsRouteManifest
  if (manifest.routes.length > 1_000) throw new Error('[Holo] Holo Panels route manifests may contain at most 1000 routes.')
  const rewrites = new Map<string, NextRewrite>()
  for (const route of manifest.routes) {
    if (!PANEL_ID.test(route.panelId) || !PANEL_ROUTE.test(route.source)) throw new Error('[Holo] Holo Panels generated an unsafe route manifest.')
    if (route.domain !== null && !PANEL_DOMAIN.test(route.domain)) throw new Error('[Holo] Holo Panels generated an unsafe tenant domain.')
    const rewrite: NextRewrite = {
      destination: `/holo/panels/${route.panelId}/custom-route?panelRoute=${route.source}`,
      ...(route.domain ? { has: [{ type: 'host', value: panelDomainPattern(route.domain) }] } : {}),
      source: route.source,
    }
    rewrites.set(`${route.domain ?? ''}:${route.source}`, rewrite)
  }
  return Object.freeze([...rewrites.values()])
}

type WebpackConfig = {
  module?: {
    rules?: unknown[]
    [key: string]: unknown
  }
  plugins?: unknown[]
  [key: string]: unknown
}

type WebpackCompilerHook = { tap(name: string, callback: () => void): void }

function createRealtimeDefinitionTreePlugin(rootDir: string): { apply(compiler: { readonly hooks: { readonly beforeRun: WebpackCompilerHook, readonly watchRun: WebpackCompilerHook } }): void } {
  return {
    apply(compiler) {
      const assertTree = () => assertRealtimeDefinitionTree(rootDir)
      compiler.hooks.beforeRun.tap('HoloRealtimeDefinitionTree', assertTree)
      compiler.hooks.watchRun.tap('HoloRealtimeDefinitionTree', assertTree)
    },
  }
}

type WebpackExternalRequest = {
  readonly request?: string
  readonly context: string
  getResolve(): (context: string, request: string) => Promise<string | false>
}

function dbRuntimeExternal(projectRoot: string) {
  const projectRequire = createRequire(join(projectRoot, 'package.json'))
  return async ({ request, context, getResolve }: WebpackExternalRequest): Promise<string | undefined> => {
    if (request !== '@holo-js/db') return
    try {
      const issuerEntry = await getResolve()(context, request)
      return issuerEntry === projectRequire.resolve(request) ? 'commonjs @holo-js/db' : undefined
    } catch {
      return
    }
  }
}

type WebpackConfigContext = {
  readonly dir: string
  readonly nextRuntime?: string
  readonly isServer: boolean
  readonly [key: string]: unknown
}

function isPackageDependencyMap(value: unknown): value is PackageDependencyMap {
  return value !== null
    && typeof value === 'object'
    && Object.values(value).every(dependency => typeof dependency === 'string')
}

function readProjectPackageManifest(): PackageManifest | null {
  try {
    const parsed = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object') {
      return null
    }

    const manifest: PackageManifest = {}
    for (const field of PACKAGE_DEPENDENCY_FIELDS) {
      const dependencies = (parsed as Partial<Record<PackageDependencyField, unknown>>)[field]
      if (isPackageDependencyMap(dependencies)) {
        manifest[field] = dependencies
      }
    }

    return manifest
  } catch {
    return null
  }
}

function isOptionalServerExternalPackageInstalled(packageName: string, manifest: PackageManifest | null): boolean {
  return PACKAGE_DEPENDENCY_FIELDS.some(field => Boolean(manifest?.[field]?.[packageName]))
}

const pathSeparatorPattern = '[\\\\/]'

function escapePathSegments(segments: readonly string[]): string {
  return segments.map(segment => segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(pathSeparatorPattern)
}

type NextFindRoot = { findRootDirAndLockFiles(directory: string): { readonly rootDir?: string } }

function loadNextFindRoot(projectRoot: string): NextFindRoot {
  const projectRequire = createRequire(join(projectRoot, 'package.json'))
  try {
    return projectRequire('next/dist/lib/find-root') as NextFindRoot
  } catch {
    return createRequire(import.meta.url)('next/dist/lib/find-root') as NextFindRoot
  }
}

function resolveTurbopackRoot(nextConfig: NextConfig, projectRoot: string): string {
  const configured = nextConfig.outputFileTracingRoot || nextConfig.turbopack?.root || process.env.NEXT_PRIVATE_OUTPUT_TRACE_ROOT
  let root = configured ? resolve(projectRoot, configured) : undefined
  if (!root) {
    try {
      root = loadNextFindRoot(projectRoot).findRootDirAndLockFiles(projectRoot).rootDir
    } catch (error) {
      throw new Error('Holo could not determine the Turbopack root for a symlinked server/realtime folder. Set turbopack.root in next.config.', { cause: error })
    }
  }
  if (!root) {
    throw new Error('Holo could not determine the Turbopack root for a symlinked server/realtime folder. Set turbopack.root in next.config.')
  }
  return existsSync(root) ? realpathSync.native(root) : root
}

function resolveRealtimeDefinitionPatterns(nextConfig: NextConfig, projectRoot: string): { readonly absolute: readonly RegExp[], readonly turbopackRelative: readonly RegExp[] } {
  const directories = resolveRealtimeDefinitionDirectories(projectRoot)
  const linkedDirectories = directories.filter(directory => !directory.endsWith('/server/realtime'))
  const turbopackRoot = linkedDirectories.length > 0 ? resolveTurbopackRoot(nextConfig, projectRoot) : undefined
  return {
    absolute: directories.map(directory => new RegExp(`^${escapePathSegments(directory.split('/'))}${pathSeparatorPattern}`)),
    turbopackRelative: linkedDirectories.map((directory) => {
      const relativeDirectory = relative(turbopackRoot as string, directory)
      if (relativeDirectory === '' || relativeDirectory.startsWith('..') || isAbsolute(relativeDirectory)) {
        throw new Error(`server/realtime resolves to ${directory}, outside the Turbopack root ${turbopackRoot}. Move the folder inside the root or set turbopack.root in next.config.`)
      }
      return new RegExp(`^(?:\\.${pathSeparatorPattern})?${escapePathSegments(relativeDirectory.replaceAll('\\', '/').split('/'))}${pathSeparatorPattern}`)
    }),
  }
}

function createRealtimeDefinitionWebpackRule(
  loaderPath: string,
  preserveServerHandlers: boolean,
  directoryPatterns: readonly RegExp[],
): Record<string, unknown> {
  return {
    test: [/(?:^|[\\/])server[\\/]realtime[\\/].+\.[cm]?[jt]sx?$/, ...directoryPatterns.map(pattern => new RegExp(`${pattern.source}.+\\.[cm]?[jt]sx?$`))],
    use: [{
      loader: loaderPath,
      options: { preserveServerHandlers },
    }],
  }
}

function createRealtimeDefinitionTurbopackRule(
  loaderPath: string,
  environment: 'browser' | 'server',
  directoryPatterns: readonly RegExp[],
): Record<string, unknown> {
  const environmentCondition = environment === 'browser'
    ? 'browser'
    : { any: ['node', 'edge-light'] }

  return {
    condition: {
      all: [
        environmentCondition,
        {
          any: [{ path: /(?:^|[\\/])server[\\/]realtime[\\/]/ }, ...directoryPatterns.map(path => ({ path }))],
        },
      ],
    },
    loaders: [{
      loader: loaderPath,
      options: { preserveServerHandlers: environment === 'server' },
    }],
    as: '*.js',
  }
}

export function withHolo<TConfig extends NextConfig>(nextConfig: TConfig = {} as TConfig): TConfig {
  process.env[NEXT_AUTH_INTERRUPTS_ENV] = '1'

  const existingExternal = nextConfig.serverExternalPackages ?? []
  const packageManifest = readProjectPackageManifest()
  const installedOptionalExternal = HOLO_OPTIONAL_SERVER_EXTERNAL_PACKAGES.filter(packageName => (
    isOptionalServerExternalPackageInstalled(packageName, packageManifest)
  ))
  const mergedExternal = [
    ...new Set([...HOLO_SERVER_EXTERNAL_PACKAGES, ...installedOptionalExternal, ...existingExternal]),
  ].filter(packageName => !HOLO_TRANSPILED_PACKAGE_SET.has(packageName))
  const mergedTranspilePackages = [
    ...new Set([...HOLO_TRANSPILED_PACKAGES, ...(nextConfig.transpilePackages ?? [])]),
  ]

  const existingExcludes = nextConfig.outputFileTracingExcludes ?? {}
  const existingGlobalExcludes = existingExcludes['/*'] ?? []
  const mergedExcludes = {
    ...existingExcludes,
    '/*': [...new Set(['./next.config.ts', './next.config.mjs', './next.config.js', ...existingGlobalExcludes])],
  }

  const existingTurbopack = nextConfig.turbopack ?? {}
  const existingIgnoreIssue = existingTurbopack.ignoreIssue ?? []
  const hasRealtime = isOptionalServerExternalPackageInstalled('@holo-js/realtime', packageManifest)
  const validationLoader = fileURLToPath(new URL('./validation-loader.mjs', import.meta.url))
  const routeLoader = fileURLToPath(new URL('./route-loader.mjs', import.meta.url))
  const serverActionLoader = fileURLToPath(new URL('./server-action-loader.mjs', import.meta.url))
  const realtimeDefinitionLoader = fileURLToPath(new URL('./realtime-definition-loader.mjs', import.meta.url))
  const realtimeDirectoryPatterns = hasRealtime ? resolveRealtimeDefinitionPatterns(nextConfig, process.cwd()) : { absolute: [], turbopackRelative: [] }
  const mergedTurbopack: TurbopackConfig = {
    ...existingTurbopack,
    rules: {
      ...(existingTurbopack.rules ?? {}),
      '*': [
        ...(existingTurbopack.rules?.['*'] ? [existingTurbopack.rules['*']].flat() : []),
        { condition: { all: ['browser', { not: 'foreign' }, { path: /\.[cm]?[jt]sx?$/ }] }, loaders: [validationLoader] },
        { condition: { all: [{ not: 'browser' }, { not: 'foreign' }, { path: /(?:^|[\\/])app[\\/].*[\\/]route\.[cm]?[jt]s$/ }] }, loaders: [routeLoader] },
        { condition: { all: [{ not: 'foreign' }, { path: /\.[cm]?[jt]sx?$/ }, { content: USE_SERVER_DIRECTIVE }] }, loaders: [serverActionLoader] },
      ],
      ...(hasRealtime
        ? {
            '*.{ts,tsx,js,jsx,mts,mjs,cts,cjs}': [
              createRealtimeDefinitionTurbopackRule(realtimeDefinitionLoader, 'browser', [...realtimeDirectoryPatterns.absolute, ...realtimeDirectoryPatterns.turbopackRelative]),
              createRealtimeDefinitionTurbopackRule(realtimeDefinitionLoader, 'server', [...realtimeDirectoryPatterns.absolute, ...realtimeDirectoryPatterns.turbopackRelative]),
            ],
          }
        : {}),
    },
    ignoreIssue: [
      ...existingIgnoreIssue,
      {
        path: CORE_RUNTIME_CHUNK_PATH,
        title: OPTIONAL_RUNTIME_IMPORT_ISSUE,
      },
      {
        path: /next\.config\.(ts|mjs|js)$/,
        title: /Encountered unexpected file in NFT list/,
      },
      {
        path: HOLO_RUNTIME_FILESYSTEM_PATH,
        title: DYNAMIC_FILESYSTEM_ACCESS_ISSUE,
      },
    ],
  }

  const userRewrites = nextConfig.rewrites
  const userWebpack = nextConfig.webpack

  return {
    ...nextConfig,
    experimental: {
      ...(nextConfig.experimental ?? {}),
      authInterrupts: true,
    },
    serverExternalPackages: mergedExternal,
    transpilePackages: mergedTranspilePackages,
    outputFileTracingExcludes: mergedExcludes,
    turbopack: mergedTurbopack,
    compiler: {
      ...nextConfig.compiler,
      define: { ...nextConfig.compiler?.define, __HOLO_APP_BASE__: nextConfig.basePath ?? '', ...holoPanelsStylesheetDefines() },
    },
    webpack(config, context) {
      const nextWebpackConfig = userWebpack?.(config, context) ?? config
      if (context.nextRuntime === 'nodejs') {
        const externals = nextWebpackConfig.externals ?? []
        nextWebpackConfig.externals = [...(Array.isArray(externals) ? externals : [externals]), dbRuntimeExternal(context.dir)]
      }
      if (hasRealtime) {
        assertRealtimeDefinitionTree(process.cwd())
        nextWebpackConfig.plugins = [...(nextWebpackConfig.plugins ?? []), createRealtimeDefinitionTreePlugin(process.cwd())]
      }
      nextWebpackConfig.module = nextWebpackConfig.module ?? {}
      nextWebpackConfig.module.rules = [
        ...(nextWebpackConfig.module.rules ?? []),
        ...(hasRealtime ? [createRealtimeDefinitionWebpackRule(realtimeDefinitionLoader, context.isServer, realtimeDirectoryPatterns.absolute)] : []),
        ...(!context.isServer ? [{ test: /\.[cm]?[jt]sx?$/, exclude: /node_modules/, use: [{ loader: validationLoader }] }] : []),
        ...(context.isServer ? [{ test: /[\\/]app[\\/].*[\\/]route\.[cm]?[jt]s$/, exclude: /node_modules/, use: [{ loader: routeLoader }] }] : []),
        { test: /\.[cm]?[jt]sx?$/, exclude: /node_modules/, use: [{ loader: serverActionLoader }] },
      ]
      return nextWebpackConfig
    },
    async rewrites() {
      const userResult = await userRewrites?.call(this)
      const panelRewrites = holoPanelsRewrites()

      const raw = process.env.STORAGE_ROUTE_PREFIX?.trim() ?? '/storage'
      const needsRewrite = raw && raw !== '/' && raw !== '/storage'

      if (panelRewrites.length > 0) {
        const storageRewrites = needsRewrite
          ? [{ source: `/${raw.replace(/^\/+|\/+$/g, '')}/:path*`, destination: '/storage/:path*' }]
          : []
        if (Array.isArray(userResult)) {
          return { beforeFiles: [...panelRewrites, ...storageRewrites], afterFiles: userResult }
        }
        if (userResult && typeof userResult === 'object') {
          const shaped = userResult as { beforeFiles?: unknown[], afterFiles?: unknown[], fallback?: unknown[] }
          return {
            ...shaped,
            beforeFiles: [...panelRewrites, ...storageRewrites, ...(Array.isArray(shaped.beforeFiles) ? shaped.beforeFiles : [])],
          }
        }
        return { beforeFiles: [...panelRewrites, ...storageRewrites] }
      }

      if (!needsRewrite) {
        return userResult ?? []
      }

      const storageRoutePrefix = `/${raw.replace(/^\/+|\/+$/g, '')}`
      const holoRewrite = {
        source: `${storageRoutePrefix}/:path*`,
        destination: '/storage/:path*',
      }

      if (Array.isArray(userResult)) {
        return [...userResult, holoRewrite]
      }

      if (userResult && typeof userResult === 'object' && !Array.isArray(userResult)) {
        const shaped = userResult as { beforeFiles?: unknown[], afterFiles?: unknown[], fallback?: unknown[] }
        return {
          ...shaped,
          beforeFiles: [...(Array.isArray(shaped.beforeFiles) ? shaped.beforeFiles : []), holoRewrite],
        }
      }

      return [holoRewrite]
    },
  }
}
