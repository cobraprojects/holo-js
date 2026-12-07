import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import { build } from 'esbuild'
import {
  normalizeHoloProjectConfig,
  type NormalizedHoloProjectConfig,
} from '@holo-js/kernel'
import { holoRuntimeInternals, renderGeneratedSchemaPlaceholder, type MigrationDefinition, type SeederDefinition } from '@holo-js/db'
import { writeTextFile } from './atomic-file'
import { errorMessage } from '../error-message'
import { loadGeneratedProjectRegistry, writeGeneratedProjectRegistry } from './registry'
import { discoverMailRegistry, MAIL_SOURCE_FILE_PATTERN, readMailSourceSnapshot, type MailSourceSnapshot } from './mail-templates'
import {
  createProjectModuleBatch,
  loadAuthorizationDiscoveryModule,
  loadBroadcastDiscoveryModule,
  loadEventsDiscoveryModule,
  loadQueueDiscoveryModule,
  type ProjectModuleBatch,
} from './runtime'
import {
  type CliModelReference,
  type DiscoveredAppCommand,
  type GeneratedCommandRegistryEntry,
  type GeneratedAuthorizationAbilityRegistryEntry,
  type GeneratedAuthorizationPolicyRegistryEntry,
  type GeneratedBroadcastRegistryEntry,
  type GeneratedChannelRegistryEntry,
  type GeneratedEventRegistryEntry,
  type GeneratedJobRegistryEntry,
  type GeneratedListenerRegistryEntry,
  type GeneratedMigrationRegistryEntry,
  type GeneratedModelRegistryEntry,
  type GeneratedProjectRegistry,
  type GeneratedSeederRegistryEntry,
  type GeneratedSourceFileEntry,
  type MinimalListenerDefinition,
  MAIL_ROOT,
  makeProjectRelativePath,
  pathExists,
} from './shared'
import {
  assertUniqueCommandTokens,
  assertUniqueEntries,
  captureAuthorizationDefinitionNames,
  collectBuiltInCasts,
  collectFiles,
  collectModelDateColumns,
  deriveBroadcastNameFromPath,
  deriveChannelPatternFromPath,
  deriveCommandNameFromPath,
  deriveEventNameFromPath,
  deriveJobNameFromPath,
  deriveListenerIdFromPath,
  findAddedAuthorizationDefinitionNames,
  hasEventDefinitionMarker,
  hasListenerDefinitionMarker,
  importProjectModule,
  inferMigrationNameFromEntry,
  isCliModelReference,
  isMigrationDefinition,
  isUnresolvedModelSchemaError,
  isSeederDefinition,
  normalizeCommandAliases,
  resolveAuthorizationTargetName,
  resolveBroadcastArtifactsPath,
  resolveCommandExport,
  resolveDiscoveredJobMetadata,
  resolveListenerEventNamesForDiscovery,
  resolveListenerEventNamesFromSource,
  resolveNamedExport,
  resolveNamedExportEntry,
  resolveRegisteredPath,
  unregisterAuthorizationDefinitionNames,
  validateMigrationName,
} from './discovery-helpers'
import type { BroadcastDiscoveryModule } from './shared'
import { loadConfigWithNormalizers } from './load-config'

type BroadcastExportEntry = {
  readonly exportName: string
  readonly value: {
    readonly name?: string
    readonly channels: readonly {
      readonly type: 'public' | 'private' | 'presence'
      readonly pattern: string
    }[]
  }
}

function resolveBroadcastExportEntry(
  moduleValue: unknown,
  discovery: BroadcastDiscoveryModule,
): BroadcastExportEntry | undefined {
  if (!moduleValue || typeof moduleValue !== 'object') {
    return undefined
  }

  const entries = Object.entries(moduleValue)
  const orderedEntries = 'default' in moduleValue
    ? [
        ['default', (moduleValue as { default?: unknown }).default] as const,
        ...entries.filter(([exportName]) => exportName !== 'default'),
      ]
    : entries

  for (const [exportName, value] of orderedEntries) {
    if (discovery.isBroadcastDefinition(value)) {
      return { exportName, value: value as BroadcastExportEntry['value'] }
    }

    if (typeof value === 'function') {
      const resolved = value(...Array.from({ length: value.length }, () => '__holo_discovery__'))
      if (discovery.isBroadcastDefinition(resolved)) {
        return { exportName, value: resolved as BroadcastExportEntry['value'] }
      }
    }
  }

  return undefined
}

async function bundleCommandModules(
  modules: ProjectModuleBatch,
  commandFiles: readonly string[],
  bundleErrors = new Map<string, string>(),
): Promise<ReadonlyMap<string, string>> {
  try {
    await modules.bundle(commandFiles)
  } catch (error) {
    const [onlyFile] = commandFiles
    if (commandFiles.length === 1 && onlyFile) {
      bundleErrors.set(onlyFile, errorMessage(error))
      return bundleErrors
    }

    const middle = Math.ceil(commandFiles.length / 2)
    await bundleCommandModules(modules, commandFiles.slice(0, middle), bundleErrors)
    await bundleCommandModules(modules, commandFiles.slice(middle), bundleErrors)
  }

  return bundleErrors
}

async function importCommandModule(
  modules: ProjectModuleBatch,
  filePath: string,
): Promise<{ readonly moduleValue: unknown } | { readonly loadError: string }> {
  try {
    return { moduleValue: await modules.import(filePath) }
  } catch (error) {
    return { loadError: errorMessage(error) }
  }
}

export async function prepareProjectDiscovery(
  projectRoot: string,
  config: NormalizedHoloProjectConfig = normalizeHoloProjectConfig(),
  prepareFramework = true,
): Promise<GeneratedProjectRegistry> {
  const generatedSchemaPath = resolve(projectRoot, config.paths.generatedSchema)
  const schemaModules = createProjectModuleBatch(projectRoot)
  let modules: ProjectModuleBatch | undefined
  try {
    if (await pathExists(generatedSchemaPath)) {
      await schemaModules.bundle([generatedSchemaPath])
      await importGeneratedSchema(projectRoot, generatedSchemaPath, schemaModules)
    }
    const schemaSource = await readFile(generatedSchemaPath, 'utf8').catch(() => undefined)
    const pendingSchema = schemaSource === undefined || schemaSource.trim() === renderGeneratedSchemaPlaceholder().trim()
    modules = createProjectModuleBatch(projectRoot, pendingSchema ? generatedSchemaPath : undefined)
    return await discoverProjectRegistry(projectRoot, config, prepareFramework, modules)
  } finally {
    await Promise.all([schemaModules.cleanup(), modules?.cleanup()])
  }
}

async function importGeneratedSchema(
  projectRoot: string,
  generatedSchemaPath: string,
  modules: ProjectModuleBatch,
): Promise<void> {
  try {
    await modules.import(generatedSchemaPath)
  } catch (error) {
    await writeTextFile(generatedSchemaPath, renderGeneratedSchemaPlaceholder())
    process.stderr.write(
      `[Holo CLI] Discarded the Generated schema "${makeProjectRelativePath(projectRoot, generatedSchemaPath)}" `
      + `because it failed to load: ${errorMessage(error).split('\n')[0]}\n`,
    )
  }
}

async function unlessAwaitingGeneratedSchema<TValue>(
  load: () => Promise<TValue>,
): Promise<{ readonly value: TValue } | undefined> {
  try {
    return { value: await load() }
  } catch (error) {
    if (isUnresolvedModelSchemaError(error)) {
      return undefined
    }

    throw error
  }
}

async function discoverModels(
  projectRoot: string,
  modelFiles: readonly string[],
  modules: ProjectModuleBatch,
  defaultConnectionName: string,
): Promise<GeneratedModelRegistryEntry[]> {
  const models: GeneratedModelRegistryEntry[] = []
  const restoreGeneratedSchemaConnection = holoRuntimeInternals.useGeneratedSchemaConnection(defaultConnectionName)
  try {
    for (const filePath of modelFiles) {
      const relativePath = makeProjectRelativePath(projectRoot, filePath)
      try {
        const moduleValue = await modules.import(filePath)
        const exportedModel = resolveNamedExportEntry(moduleValue, isCliModelReference)
        if (!exportedModel) {
          throw new Error(`Discovered model "${relativePath}" does not export a Holo model.`)
        }

        const casts = collectBuiltInCasts(exportedModel.value.definition.casts)
        const dateColumns = collectModelDateColumns(exportedModel.value.definition)
        models.push({
          sourcePath: relativePath,
          name: exportedModel.value.definition.name,
          tableName: exportedModel.value.definition.table.tableName,
          prunable: Boolean(exportedModel.value.definition.prunable),
          ...(exportedModel.exportName === 'default' ? {} : { exportName: exportedModel.exportName }),
          ...(casts ? { casts } : {}),
          ...(dateColumns ? { dateColumns } : {}),
        })
      } catch (error) {
        if (!isUnresolvedModelSchemaError(error)) {
          throw error
        }
      }
    }
  } finally {
    restoreGeneratedSchemaConnection()
  }

  return models
}

async function discoverProjectRegistry(
  projectRoot: string,
  config: NormalizedHoloProjectConfig,
  prepareFramework: boolean,
  modules: ProjectModuleBatch,
): Promise<GeneratedProjectRegistry> {
  const loadedConfig = await loadConfigWithNormalizers(projectRoot, {
    processEnv: process.env,
  })
  const modelsRoot = resolve(projectRoot, config.paths.models)
  const migrationsRoot = resolve(projectRoot, config.paths.migrations)
  const seedersRoot = resolve(projectRoot, config.paths.seeders)
  const commandsRoot = resolve(projectRoot, config.paths.commands)
  const jobsRoot = resolve(projectRoot, config.paths.jobs)
  const eventsRoot = resolve(projectRoot, config.paths.events)
  const listenersRoot = resolve(projectRoot, config.paths.listeners)
  const broadcastPath = resolveBroadcastArtifactsPath(config, 'broadcast')
  const channelsPath = resolveBroadcastArtifactsPath(config, 'channels')
  const broadcastRoot = resolve(projectRoot, broadcastPath)
  const channelsRoot = resolve(projectRoot, channelsPath)
  const policiesRoot = resolve(projectRoot, config.paths.authorizationPolicies ?? 'server/policies')
  const abilitiesRoot = resolve(projectRoot, config.paths.authorizationAbilities ?? 'server/abilities')
  const [modelFiles, migrationFiles, seederFiles, commandFiles, jobFiles, eventFiles, listenerFiles, broadcastFiles, channelFiles] = await Promise.all([
    collectFiles(modelsRoot),
    collectFiles(migrationsRoot),
    collectFiles(seedersRoot),
    collectFiles(commandsRoot),
    collectFiles(jobsRoot),
    collectFiles(eventsRoot),
    collectFiles(listenersRoot),
    collectFiles(broadcastRoot),
    collectFiles(channelsRoot),
  ])
  const [policyFiles, abilityFiles] = await Promise.all([
    collectFiles(policiesRoot),
    collectFiles(abilitiesRoot),
  ])
  await modules.bundle([
    ...modelFiles,
    ...seederFiles,
    ...jobFiles,
    ...eventFiles,
    ...listenerFiles,
    ...broadcastFiles,
    ...channelFiles,
    ...policyFiles,
    ...abilityFiles,
  ])
  const commandBundleErrors = await bundleCommandModules(modules, commandFiles)

  const models = await discoverModels(
    projectRoot,
    modelFiles,
    modules,
    holoRuntimeInternals.resolveRuntimeDefaultConnectionName({ db: loadedConfig.database }),
  )
  assertUniqueEntries('model', models)

  const migrations: GeneratedMigrationRegistryEntry[] = migrationFiles.map((filePath) => {
    const relativePath = makeProjectRelativePath(projectRoot, filePath)
    return { sourcePath: relativePath, name: basename(relativePath, extname(relativePath)) }
  })
  assertUniqueEntries('migration', migrations)

  const seeders: GeneratedSeederRegistryEntry[] = []
  for (const filePath of seederFiles) {
    const relativePath = makeProjectRelativePath(projectRoot, filePath)
    try {
      const moduleValue = await modules.import(filePath)
      const seeder = resolveNamedExport(moduleValue, isSeederDefinition)
      if (!seeder) {
        throw new Error(`Discovered seeder "${relativePath}" does not export a Holo seeder.`)
      }

      seeders.push({
        sourcePath: relativePath,
        name: seeder.name,
      })
    } catch (error) {
      if (!isUnresolvedModelSchemaError(error)) {
        throw error
      }
    }
  }
  assertUniqueEntries('seeder', seeders)

  const commands: GeneratedCommandRegistryEntry[] = []
  const failedCommands: GeneratedCommandRegistryEntry[] = []
  for (const filePath of commandFiles) {
    const relativePath = makeProjectRelativePath(projectRoot, filePath)
    const sourceHash = await hashSourceFile(filePath)
    const bundleError = commandBundleErrors.get(filePath)
    const loaded = bundleError === undefined ? await importCommandModule(modules, filePath) : { loadError: bundleError }
    if ('loadError' in loaded) {
      failedCommands.push({
        sourcePath: relativePath,
        name: deriveCommandNameFromPath(commandsRoot, filePath),
        aliases: [],
        description: `Failed to load: ${loaded.loadError}`,
        loadFailed: true,
        ...(sourceHash ? { sourceHash } : {}),
      })
      continue
    }

    const command = resolveCommandExport(loaded.moduleValue)
    if (!command) {
      throw new Error(`Discovered command "${relativePath}" does not export a Holo command.`)
    }

    const aliases = normalizeCommandAliases(command.aliases) ?? []
    commands.push({
      sourcePath: relativePath,
      name: command.name?.trim() || deriveCommandNameFromPath(commandsRoot, filePath),
      aliases,
      description: command.description,
      ...(command.usage ? { usage: command.usage } : {}),
      ...(sourceHash ? { sourceHash } : {}),
    })
  }
  assertUniqueEntries('command', commands)
  assertUniqueCommandTokens(commands)
  commands.push(...failedCommands)

  const jobs: GeneratedJobRegistryEntry[] = []
  const queueDiscovery = jobFiles.length > 0
    ? await loadQueueDiscoveryModule(projectRoot)
    : undefined
  for (const filePath of jobFiles) {
    const relativePath = makeProjectRelativePath(projectRoot, filePath)
    const loaded = await unlessAwaitingGeneratedSchema(() => modules.import(filePath))
    if (!loaded) {
      continue
    }

    const sourceHash = await hashSourceFile(filePath)
    const exportedJob = resolveNamedExportEntry(
      loaded.value,
      (value): value is unknown => queueDiscovery!.isQueueJobDefinition(value),
    )
    if (!exportedJob) {
      throw new Error(`Discovered job "${relativePath}" does not export a Holo job.`)
    }

    const normalizedJob = queueDiscovery!.normalizeQueueJobDefinition(exportedJob.value)
    jobs.push({
      ...resolveDiscoveredJobMetadata(
        normalizedJob,
        relativePath,
        deriveJobNameFromPath(jobsRoot, filePath),
        loadedConfig.queue,
      ),
      exportName: exportedJob.exportName,
      ...(sourceHash ? { sourceHash } : {}),
    })
  }
  assertUniqueEntries('job', jobs)

  const events: GeneratedEventRegistryEntry[] = []
  const eventsDiscovery = (eventFiles.length > 0 || listenerFiles.length > 0)
    ? await loadEventsDiscoveryModule(projectRoot)
    : undefined
  const eventNamesByReference = new Map<object, string>()
  const discoveredEventNamesBySourcePath = new Map<string, string>()
  let hasEventsAwaitingGeneratedSchema = false
  for (const filePath of eventFiles) {
    const relativePath = makeProjectRelativePath(projectRoot, filePath)
    const loaded = await unlessAwaitingGeneratedSchema(() => modules.import(filePath))
    if (!loaded) {
      hasEventsAwaitingGeneratedSchema = true
      continue
    }

    const sourceHash = await hashSourceFile(filePath)
    const exportedEvent = resolveNamedExportEntry(
      loaded.value,
      (value): value is object => hasEventDefinitionMarker(value),
    )
    if (!exportedEvent || !eventsDiscovery!.isEventDefinition(exportedEvent.value)) {
      throw new Error(`Discovered event "${relativePath}" does not export a Holo event.`)
    }

    const normalizedEvent = eventsDiscovery!.normalizeEventDefinition(exportedEvent.value)
    const name = normalizedEvent.name?.trim() || deriveEventNameFromPath(eventsRoot, filePath)
    eventNamesByReference.set(exportedEvent.value, name)
    discoveredEventNamesBySourcePath.set(relativePath, name)
    events.push({
      sourcePath: relativePath,
      name,
      exportName: exportedEvent.exportName,
      ...(sourceHash ? { sourceHash } : {}),
    })
  }
  assertUniqueEntries('event', events)
  const discoveredEventNames = new Set(events.map(entry => entry.name))

  const listeners: GeneratedListenerRegistryEntry[] = []
  for (const filePath of listenerFiles) {
    const relativePath = makeProjectRelativePath(projectRoot, filePath)
    const loaded = await unlessAwaitingGeneratedSchema(() => modules.import(filePath))
    if (!loaded) {
      continue
    }

    const sourceHash = await hashSourceFile(filePath)
    const exportedListener = resolveNamedExportEntry(
      loaded.value,
      (value): value is object => hasListenerDefinitionMarker(value),
    )
    if (!exportedListener || !eventsDiscovery!.isListenerDefinition(exportedListener.value)) {
      throw new Error(`Discovered listener "${relativePath}" does not export a Holo listener.`)
    }

    let eventNames: readonly string[]
    try {
      eventNames = resolveListenerEventNamesForDiscovery(
        exportedListener.value as MinimalListenerDefinition,
        eventNamesByReference,
      )
    } catch (error) {
      if (
        !(error instanceof Error)
        || error.message !== '[Holo Events] Listener event references must resolve to explicit event names before discovery registration.'
      ) {
        /* v8 ignore next 3 -- defensive passthrough for unexpected listener discovery errors */
        throw error
      }

      eventNames = await resolveListenerEventNamesFromSource(projectRoot, filePath, discoveredEventNamesBySourcePath)
    }
    const normalizedListener = eventsDiscovery!.normalizeListenerDefinition(exportedListener.value)
    const listenerId = normalizedListener.name?.trim() || deriveListenerIdFromPath(listenersRoot, filePath)
    const unknownEventName = eventNames.find(eventName => !discoveredEventNames.has(eventName))
    if (unknownEventName !== undefined) {
      if (hasEventsAwaitingGeneratedSchema) {
        continue
      }

      throw new Error(`Listener "${listenerId}" references unknown event "${unknownEventName}".`)
    }

    listeners.push({
      sourcePath: relativePath,
      id: listenerId,
      eventNames,
      exportName: exportedListener.exportName,
      ...(sourceHash ? { sourceHash } : {}),
    })
  }
  assertUniqueEntries('listener', listeners.map(entry => ({
    name: entry.id,
    sourcePath: entry.sourcePath,
  })))
  listeners.sort((left, right) => left.id.localeCompare(right.id))

  const broadcastDiscovery = (broadcastFiles.length > 0 || channelFiles.length > 0)
    ? await loadBroadcastDiscoveryModule(projectRoot)
    : undefined

  const broadcast: GeneratedBroadcastRegistryEntry[] = []
  for (const filePath of broadcastFiles) {
    const relativePath = makeProjectRelativePath(projectRoot, filePath)
    const loaded = await unlessAwaitingGeneratedSchema(async () => resolveBroadcastExportEntry(
      await modules.import(filePath),
      broadcastDiscovery!,
    ))
    if (!loaded) {
      continue
    }

    const exportedBroadcast = loaded.value
    if (!exportedBroadcast) {
      throw new Error(`Discovered broadcast "${relativePath}" does not export a Holo broadcast definition.`)
    }

    const normalizedBroadcast = exportedBroadcast.value
    broadcast.push({
      sourcePath: relativePath,
      name: normalizedBroadcast.name?.trim() || deriveBroadcastNameFromPath(broadcastRoot, filePath),
      exportName: exportedBroadcast.exportName,
      channels: normalizedBroadcast.channels.map(channel => ({
        type: channel.type,
        pattern: channel.pattern,
      })),
    })
  }
  assertUniqueEntries('broadcast', broadcast)
  broadcast.sort((left, right) => left.sourcePath.localeCompare(right.sourcePath))

  const channels: GeneratedChannelRegistryEntry[] = []
  for (const filePath of channelFiles) {
    const relativePath = makeProjectRelativePath(projectRoot, filePath)
    const loaded = await unlessAwaitingGeneratedSchema(() => modules.import(filePath))
    if (!loaded) {
      continue
    }

    const exportedChannel = resolveNamedExportEntry(
      loaded.value,
      (value): value is object => broadcastDiscovery!.isChannelDefinition(value),
    )
    if (!exportedChannel) {
      throw new Error(`Discovered channel "${relativePath}" does not export a Holo channel definition.`)
    }

    const normalizedChannel = exportedChannel.value as {
      readonly pattern: string
      readonly type: 'private' | 'presence'
      readonly guard?: unknown
      readonly whispers: Readonly<Record<string, unknown>>
    }
    const pattern = normalizedChannel.pattern || deriveChannelPatternFromPath(channelsRoot, filePath)
    channels.push({
      sourcePath: relativePath,
      pattern,
      exportName: exportedChannel.exportName,
      ...(typeof normalizedChannel.guard === 'string' ? { guard: normalizedChannel.guard } : {}),
      type: normalizedChannel.type,
      params: broadcastDiscovery!.broadcastInternals.extractChannelPatternParamNames(pattern),
      whispers: Object.freeze(Object.keys(normalizedChannel.whispers)),
    })
  }
  assertUniqueEntries('channel', channels.map(entry => ({
    name: entry.pattern,
    sourcePath: entry.sourcePath,
  })))
  channels.sort((left, right) => left.sourcePath.localeCompare(right.sourcePath))

  const authorizationDiscovery = (policyFiles.length > 0 || abilityFiles.length > 0)
    ? await loadAuthorizationDiscoveryModule(projectRoot)
    : undefined

  const authorizationPolicies: GeneratedAuthorizationPolicyRegistryEntry[] = []
  for (const filePath of policyFiles) {
    const relativePath = makeProjectRelativePath(projectRoot, filePath)
    const authorizationStateBeforeImport = authorizationDiscovery!.authorizationInternals.getAuthorizationRuntimeState()
    const existingPolicyNames = captureAuthorizationDefinitionNames(authorizationStateBeforeImport.policiesByName)
    const existingAbilityNames = captureAuthorizationDefinitionNames(authorizationStateBeforeImport.abilitiesByName)

    try {
      const loaded = await unlessAwaitingGeneratedSchema(() => modules.import(filePath))
      if (!loaded) {
        continue
      }

      const exportedPolicy = resolveNamedExportEntry(
        loaded.value,
        (value): value is object => authorizationDiscovery!.isAuthorizationPolicyDefinition(value),
      )
      if (!exportedPolicy) {
        throw new Error(`Discovered policy "${relativePath}" does not export a Holo policy.`)
      }

      const authorizationStateAfterImport = authorizationDiscovery!.authorizationInternals.getAuthorizationRuntimeState()
      const addedPolicyNames = findAddedAuthorizationDefinitionNames(authorizationStateAfterImport.policiesByName, existingPolicyNames)
      const addedAbilityNames = findAddedAuthorizationDefinitionNames(authorizationStateAfterImport.abilitiesByName, existingAbilityNames)

      if (addedPolicyNames.length !== 1 || addedAbilityNames.length !== 0) {
        throw new Error(
          `Discovered policy "${relativePath}" must register exactly one Holo policy and zero Holo abilities (found ${addedPolicyNames.length} policies and ${addedAbilityNames.length} abilities).`,
        )
      }

      const normalizedPolicy = exportedPolicy.value as {
        readonly name: string
        readonly target: object
        readonly class?: Readonly<Record<string, unknown>>
        readonly record?: Readonly<Record<string, unknown>>
      }
      authorizationPolicies.push({
        sourcePath: relativePath,
        name: normalizedPolicy.name.trim(),
        exportName: exportedPolicy.exportName,
        target: resolveAuthorizationTargetName(normalizedPolicy.target) ?? 'Object',
        classActions: Object.freeze(Object.keys(normalizedPolicy.class ?? {})),
        recordActions: Object.freeze(Object.keys(normalizedPolicy.record ?? {})),
      })
    } finally {
      const authorizationStateAfterDiscovery = authorizationDiscovery!.authorizationInternals.getAuthorizationRuntimeState()
      unregisterAuthorizationDefinitionNames(
        authorizationDiscovery!,
        findAddedAuthorizationDefinitionNames(authorizationStateAfterDiscovery.policiesByName, existingPolicyNames),
        findAddedAuthorizationDefinitionNames(authorizationStateAfterDiscovery.abilitiesByName, existingAbilityNames),
      )
    }
  }
  assertUniqueEntries('policy', authorizationPolicies.map(entry => ({
    name: entry.name,
    sourcePath: entry.sourcePath,
  })))
  authorizationPolicies.sort((left, right) => left.sourcePath.localeCompare(right.sourcePath))

  const authorizationAbilities: GeneratedAuthorizationAbilityRegistryEntry[] = []
  for (const filePath of abilityFiles) {
    const relativePath = makeProjectRelativePath(projectRoot, filePath)
    const authorizationStateBeforeImport = authorizationDiscovery!.authorizationInternals.getAuthorizationRuntimeState()
    const existingPolicyNames = captureAuthorizationDefinitionNames(authorizationStateBeforeImport.policiesByName)
    const existingAbilityNames = captureAuthorizationDefinitionNames(authorizationStateBeforeImport.abilitiesByName)

    try {
      const loaded = await unlessAwaitingGeneratedSchema(() => modules.import(filePath))
      if (!loaded) {
        continue
      }

      const exportedAbility = resolveNamedExportEntry(
        loaded.value,
        (value): value is object => authorizationDiscovery!.isAuthorizationAbilityDefinition(value),
      )
      if (!exportedAbility) {
        throw new Error(`Discovered ability "${relativePath}" does not export a Holo ability.`)
      }

      const authorizationStateAfterImport = authorizationDiscovery!.authorizationInternals.getAuthorizationRuntimeState()
      const addedPolicyNames = findAddedAuthorizationDefinitionNames(authorizationStateAfterImport.policiesByName, existingPolicyNames)
      const addedAbilityNames = findAddedAuthorizationDefinitionNames(authorizationStateAfterImport.abilitiesByName, existingAbilityNames)

      if (addedPolicyNames.length !== 0 || addedAbilityNames.length !== 1) {
        throw new Error(
          `Discovered ability "${relativePath}" must register exactly one Holo ability and zero Holo policies (found ${addedPolicyNames.length} policies and ${addedAbilityNames.length} abilities).`,
        )
      }

      const normalizedAbility = exportedAbility.value as {
        readonly name: string
      }

      authorizationAbilities.push({
        sourcePath: relativePath,
        name: normalizedAbility.name.trim(),
        exportName: exportedAbility.exportName,
      })
    } finally {
      const authorizationStateAfterDiscovery = authorizationDiscovery!.authorizationInternals.getAuthorizationRuntimeState()
      unregisterAuthorizationDefinitionNames(
        authorizationDiscovery!,
        findAddedAuthorizationDefinitionNames(authorizationStateAfterDiscovery.policiesByName, existingPolicyNames),
        findAddedAuthorizationDefinitionNames(authorizationStateAfterDiscovery.abilitiesByName, existingAbilityNames),
      )
    }
  }
  assertUniqueEntries('ability', authorizationAbilities.map(entry => ({
    name: entry.name,
    sourcePath: entry.sourcePath,
  })))
  authorizationAbilities.sort((left, right) => left.sourcePath.localeCompare(right.sourcePath))
  const mailSnapshot = await readMailSourceSnapshot(projectRoot)
  const mail = await discoverMailRegistry(projectRoot, mailSnapshot)
  const mailSources = hashSourceSnapshot(projectRoot, mailSnapshot)

  const registry: GeneratedProjectRegistry = {
    version: 1,
    generatedAt: new Date().toISOString(),
    paths: {
      models: config.paths.models,
      migrations: config.paths.migrations,
      seeders: config.paths.seeders,
      commands: config.paths.commands,
      jobs: config.paths.jobs,
      events: config.paths.events,
      listeners: config.paths.listeners,
      broadcast: broadcastPath,
      channels: channelsPath,
      authorizationPolicies: config.paths.authorizationPolicies ?? 'server/policies',
      authorizationAbilities: config.paths.authorizationAbilities ?? 'server/abilities',
      generatedSchema: config.paths.generatedSchema,
    },
    models,
    migrations,
    seeders,
    commands,
    jobs,
    events,
    listeners,
    broadcast,
    channels,
    authorizationPolicies,
    authorizationAbilities,
    ...(mail ? { mail } : {}),
    mailSources,
  }

  await writeGeneratedProjectRegistry(projectRoot, registry, prepareFramework)
  return registry
}

function withoutShadowedFailedCommands(
  entries: readonly GeneratedCommandRegistryEntry[],
): GeneratedCommandRegistryEntry[] {
  const tokens = new Set(entries.filter(entry => !entry.loadFailed).flatMap(entry => [entry.name, ...entry.aliases]))
  return entries.filter((entry) => {
    if (!entry.loadFailed) return true
    if (tokens.has(entry.name)) return false
    tokens.add(entry.name)
    return true
  })
}

function hashSourceSnapshot(projectRoot: string, snapshot: MailSourceSnapshot): GeneratedSourceFileEntry[] {
  return [...snapshot].map(([filePath, contents]) => {
    return { sourcePath: makeProjectRelativePath(projectRoot, filePath), sourceHash: hashContents(contents) }
  })
}

async function areSourceFilesCurrent(
  projectRoot: string,
  sourceRoot: string,
  entries: readonly GeneratedSourceFileEntry[],
  pattern?: RegExp,
): Promise<boolean> {
  const sourceFiles = await collectFiles(resolve(projectRoot, sourceRoot), pattern)
  const registeredHashes = new Map(entries.map(entry => [entry.sourcePath, entry.sourceHash]))
  if (sourceFiles.length !== registeredHashes.size) return false

  for (const filePath of sourceFiles) {
    const registeredHash = registeredHashes.get(makeProjectRelativePath(projectRoot, filePath))
    if (registeredHash === undefined || registeredHash !== await hashSourceFile(filePath)) return false
  }

  return true
}

async function areCommandsCurrent(
  projectRoot: string,
  config: NormalizedHoloProjectConfig,
  registry: GeneratedProjectRegistry,
): Promise<boolean> {
  if (registry.commands.some(entry => entry.loadFailed)) return false
  if (registry.paths.commands !== config.paths.commands) return false
  return areSourceFilesCurrent(projectRoot, config.paths.commands, registry.commands)
}

async function areCommandDefinitionsCurrent(
  projectRoot: string,
  config: NormalizedHoloProjectConfig,
  registry: GeneratedProjectRegistry,
): Promise<boolean> {
  if (registry.paths.jobs !== config.paths.jobs) return false
  if (registry.paths.events !== config.paths.events) return false
  if (registry.paths.listeners !== config.paths.listeners) return false

  return await areSourceFilesCurrent(projectRoot, config.paths.jobs, registry.jobs)
    && await areSourceFilesCurrent(projectRoot, config.paths.events, registry.events)
    && await areSourceFilesCurrent(projectRoot, config.paths.listeners, registry.listeners)
    && await areSourceFilesCurrent(projectRoot, MAIL_ROOT, registry.mailSources ?? [], MAIL_SOURCE_FILE_PATTERN)
}

async function loadCommandDiscoveryRegistry(
  projectRoot: string,
  config: NormalizedHoloProjectConfig,
): Promise<GeneratedProjectRegistry> {
  const cachedRegistry = await loadGeneratedProjectRegistry(projectRoot)
  if (!cachedRegistry || !await areCommandsCurrent(projectRoot, config, cachedRegistry)) {
    return prepareProjectDiscovery(projectRoot, config)
  }
  if (await areCommandDefinitionsCurrent(projectRoot, config, cachedRegistry)) return cachedRegistry
  return prepareProjectDiscovery(projectRoot, config).catch(async () => await loadGeneratedProjectRegistry(projectRoot) ?? cachedRegistry)
}

function hashContents(contents: Buffer): string {
  return createHash('sha256').update(contents).digest('hex')
}

async function hashSourceFile(filePath: string): Promise<string | undefined> {
  const contents = await readFile(filePath).catch(() => undefined)
  return contents === undefined ? undefined : hashContents(contents)
}

type DefinitionsLoadedMarkers = Set<string>

function definitionsLoadedMarkers(): DefinitionsLoadedMarkers {
  const host = globalThis as typeof globalThis & { __holoAppCommandDefinitionsLoaded__?: DefinitionsLoadedMarkers }
  host.__holoAppCommandDefinitionsLoaded__ ??= new Set<string>()
  return host.__holoAppCommandDefinitionsLoaded__
}

async function definitionsImportCommand(
  projectRoot: string,
  definitionPaths: readonly string[],
  commandPath: string,
): Promise<boolean> {
  const { packageSubpathResolutionInternals, projectTsconfigInternals } = await import('@holo-js/core')
  const result = await projectTsconfigInternals.withLoaderTsconfig(projectRoot, tsconfigPath => build({
    absWorkingDir: projectRoot,
    bundle: true,
    entryPoints: [...definitionPaths],
    outdir: join(projectRoot, '.holo-js', 'runtime', 'command-graph'),
    write: false,
    metafile: true,
    format: 'esm',
    logLevel: 'silent',
    packages: 'external',
    platform: 'node',
    target: 'node22',
    tsconfig: tsconfigPath,
    plugins: [packageSubpathResolutionInternals.createPackageSubpathResolutionPlugin()],
  })).catch(() => undefined)
  return Object.keys(result?.metafile.inputs ?? {}).some(input => resolve(projectRoot, input) === commandPath)
}

async function importAppCommandAndInstallDefinitionImporter(
  projectRoot: string,
  registry: GeneratedProjectRegistry,
  commandPath: string,
): Promise<unknown> {
  const definitionPaths = [...registry.jobs, ...registry.events, ...registry.listeners]
    .map(entry => resolve(projectRoot, entry.sourcePath))
  if (definitionPaths.length === 0) return importProjectModule(projectRoot, commandPath)
  const { holoRuntimeInternals: coreRuntimeInternals } = await import('@holo-js/core')
  const runtimeRoot = join(projectRoot, '.holo-js', 'runtime')
  await mkdir(runtimeRoot, { recursive: true })
  const markerDirectory = await mkdtemp(join(runtimeRoot, 'command-'))
  const marker = randomUUID()
  const markerPath = join(markerDirectory, 'definitions-loaded.mjs')
  let importDefinition: Awaited<ReturnType<typeof coreRuntimeInternals.loadProjectDefinitionRuntimeModules>>
  try {
    await writeFile(markerPath, `globalThis.__holoAppCommandDefinitionsLoaded__?.add(${JSON.stringify(marker)})\n`, 'utf8')
    definitionsLoadedMarkers()
    try {
      importDefinition = await coreRuntimeInternals.loadProjectDefinitionRuntimeModules(projectRoot, [...definitionPaths, markerPath, commandPath])
    } catch (error) {
      if (definitionsLoadedMarkers().has(marker) || await definitionsImportCommand(projectRoot, definitionPaths, commandPath)) throw error
      return importProjectModule(projectRoot, commandPath)
    }
  } finally {
    definitionsLoadedMarkers().delete(marker)
    await rm(markerDirectory, { recursive: true, force: true })
  }
  coreRuntimeInternals.setProjectDefinitionImporter(projectRoot, importDefinition)
  return importDefinition(commandPath)
}

export async function discoverAppCommands(
  projectRoot: string,
  config: NormalizedHoloProjectConfig = normalizeHoloProjectConfig(),
): Promise<DiscoveredAppCommand[]> {
  const registry = await loadCommandDiscoveryRegistry(projectRoot, config)

  return withoutShadowedFailedCommands(registry.commands)
    .map(entry => ({
      sourcePath: entry.sourcePath,
      name: entry.name,
      aliases: entry.aliases,
      description: entry.description,
      ...(entry.usage ? { usage: entry.usage } : {}),
      ...(entry.loadFailed ? { loadFailed: entry.loadFailed } : {}),
      async load() {
        const moduleValue = await importAppCommandAndInstallDefinitionImporter(projectRoot, registry, resolve(projectRoot, entry.sourcePath))
        const command = resolveCommandExport(moduleValue)
        if (!command) {
          throw new Error(`Discovered command "${entry.sourcePath}" does not export a Holo command.`)
        }

        return command
      },
    }))
    .sort((left, right) => left.name.localeCompare(right.name))
}

export async function loadRegisteredModels(
  projectRoot: string,
  config: NormalizedHoloProjectConfig,
): Promise<CliModelReference[]> {
  const models: CliModelReference[] = []

  for (const entry of config.models) {
    const moduleValue = await importProjectModule(projectRoot, resolveRegisteredPath(projectRoot, entry))
    const model = resolveNamedExport(moduleValue, isCliModelReference)
    if (!model) {
      throw new Error(`Registered model "${entry}" does not export a Holo model.`)
    }

    models.push(model)
  }

  return models
}

export async function loadRegisteredMigrations(
  projectRoot: string,
  config: NormalizedHoloProjectConfig,
): Promise<MigrationDefinition[]> {
  const migrations: MigrationDefinition[] = []

  for (const entry of config.migrations) {
    const moduleValue = await importProjectModule(projectRoot, resolveRegisteredPath(projectRoot, entry))
    const migration = resolveNamedExport(moduleValue, isMigrationDefinition)
    if (!migration) {
      throw new Error(`Registered migration "${entry}" does not export a Holo migration.`)
    }

    migrations.push({
      ...migration,
      name: migration.name ? validateMigrationName(migration.name) : inferMigrationNameFromEntry(entry),
    })
  }

  return migrations
}

export async function loadRegisteredSeeders(
  projectRoot: string,
  config: NormalizedHoloProjectConfig,
): Promise<SeederDefinition[]> {
  const seeders: SeederDefinition[] = []

  for (const entry of config.seeders) {
    const moduleValue = await importProjectModule(projectRoot, resolveRegisteredPath(projectRoot, entry))
    const seeder = resolveNamedExport(moduleValue, isSeederDefinition)
    if (!seeder) {
      throw new Error(`Registered seeder "${entry}" does not export a Holo seeder.`)
    }

    seeders.push(seeder)
  }

  return seeders
}

export {
  collectImportedBindingsBySource,
  extractListensToItems,
  resolveListenerEventNamesForDiscovery,
  resolveListenerEventNamesFromSource,
  resolveNamedExport,
  resolveNamedExportEntry,
} from './discovery-helpers'
