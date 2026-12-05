/* v8 ignore file -- type declarations only */
import type { DatabaseContext } from '../core/DatabaseContext'
import type { GeneratedSchemaTable } from '../schema/generated'
import type { AnyColumnDefinition, ColumnDefinition, InferInsert, InferSelect, InferUpdate, TableColumnsShape, TableDefinition, VectorValue } from '../schema/types'
import type { Entity, ModelBase, ModelRelationMethods } from './Entity'
import type { ModelQueryBuilder } from './ModelQueryBuilder'
import type { ModelCollection } from './collection'
import type { TableWildcardSelection } from '../query/selectionTypes'

export type ModelInsertPayload<TTable extends TableDefinition> = Partial<InferInsert<TTable>>
export type ModelUpdatePayload<TTable extends TableDefinition> = Partial<InferUpdate<TTable>>
export type ModelRecord<TTable extends TableDefinition> = InferSelect<TTable>
export type { GeneratedSchemaTable }
export type ModelAttributeKey<TTable extends TableDefinition> = Extract<keyof InferSelect<TTable>, string>
export type ModelColumnName<TTable extends TableDefinition> = ModelAttributeKey<TTable> | `${string}.${ModelAttributeKey<TTable>}`
export type ModelWritableAttributeKey<TTable extends TableDefinition> = Extract<keyof InferUpdate<TTable>, string>
export type ModelWritableColumnName<TTable extends TableDefinition> = ModelWritableAttributeKey<TTable> | `${TTable['tableName']}.${ModelWritableAttributeKey<TTable>}`
type ModelArithmeticAttributeKey<TTable extends TableDefinition> = string extends ModelWritableAttributeKey<TTable>
  ? string
  : Extract<{
    [K in keyof InferUpdate<TTable>]-?: NonNullable<InferUpdate<TTable>[K]> extends number | bigint | string ? K : never
  }[keyof InferUpdate<TTable>], string>
export type ModelArithmeticColumnName<TTable extends TableDefinition> = ModelArithmeticAttributeKey<TTable> | `${TTable['tableName']}.${ModelArithmeticAttributeKey<TTable>}`
export type ModelColumnReference<TTable extends TableDefinition> = ModelColumnName<TTable> | `${string}.${string}`
export type ModelJsonColumnPath<TTable extends TableDefinition> = ModelColumnName<TTable> | `${ModelColumnName<TTable>}->${string}`
export type ModelWritableJsonColumnPath<TTable extends TableDefinition> = ModelWritableColumnName<TTable> | `${ModelWritableColumnName<TTable>}->${string}`
export type ModelAggregateColumn<TTable extends TableDefinition, TJoinedTables extends string = never> = ModelColumnName<TTable> | `${TJoinedTables}.${string}`
export type ModelSelectableColumn<TTable extends TableDefinition, TJoinedTables extends string = never> = ModelColumnName<TTable>
  | `${ModelColumnName<TTable>} as ${string}`
  | TableWildcardSelection<TTable['tableName'] | TJoinedTables>
export interface AnyModelDefinition {
  readonly kind: 'model'
  readonly table: TableDefinition
  readonly untyped: boolean
  readonly name: string
  readonly primaryKey: string
  readonly connectionName?: string
  readonly morphClass: string
  readonly with: readonly string[]
  readonly pendingAttributes: Partial<Record<string, unknown>>
  readonly preventLazyLoading: boolean
  readonly preventAccessingMissingAttributes: boolean
  readonly automaticEagerLoading: boolean
  readonly timestamps: boolean
  readonly createdAtColumn?: string
  readonly updatedAtColumn?: string
  readonly fillable: readonly string[]
  readonly hasExplicitFillable?: boolean
  readonly guarded: readonly string[]
  readonly hasExplicitGuarded?: boolean
  readonly relations: RelationMap
  readonly casts: Record<string, ModelCastDefinition>
  readonly accessors: Record<string, ModelAccessor>
  readonly mutators: Record<string, ModelMutator>
  readonly hidden: readonly string[]
  readonly visible: readonly string[]
  readonly appended: readonly string[]
  readonly serializeDate?: ModelDateSerializer
  readonly massPrunable: boolean
  readonly touches: readonly string[]
  readonly replicationExcludes: readonly string[]
  readonly softDeletes: boolean
  readonly deletedAtColumn?: string
  readonly events: Partial<Record<ModelLifecycleEventName, readonly ModelLifecycleEventHandler[]>>
  readonly observers: readonly unknown[]
}
export type AnyModelReference = ModelReference
export interface AnyEntity {
  getRepository(): { definition: AnyModelDefinition }
  toAttributes(): Record<string, unknown>
  getChanges(): Record<string, unknown>
}
export type AnyModelQueryBuilder = ModelQueryBuilder<TableDefinition>
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- declaration merging hook for app model registries
export interface RegisteredModels {}
export type RegisteredModelName = Extract<keyof RegisteredModels, string>
export type RegisteredModelReference<TName extends RegisteredModelName> = RegisteredModels[TName]
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- declaration merging hook for app model registries
export interface RegisteredModelDefinitions {}
export type NamedModelReference<TName extends RegisteredModelName> = RegisteredModelReference<TName> & { readonly '~registeredModelName'?: TName }
type NamedModelReferenceName<TReference>
  = TReference extends { readonly '~registeredModelName'?: infer TName extends RegisteredModelName } ? TName : never
type ResolveModelDefinition<TReference>
  = TReference extends unknown
    ? NamedModelReferenceName<TReference> extends infer TName extends keyof RegisteredModelDefinitions
      ? [TName] extends [never] ? TReference : RegisteredModelDefinitions[TName]
      : TReference
    : never
export type ModelDefinitionLike<TTable extends TableDefinition = TableDefinition>
  = | (AnyModelDefinition & { readonly table: TTable })
    | { readonly definition: AnyModelDefinition & { readonly table: TTable } }

export interface ModelScopeMap<TTable extends TableDefinition = TableDefinition> {
  readonly [key: string]: (query: ModelQueryBuilder<TTable>, ...args: readonly unknown[]) => ModelQueryBuilder<TTable>
}

export type RelationConstraintDefinition = (query: ModelQueryBuilder<TableDefinition>) => unknown

type RelationConstraintCallback<TQuery> = { bivarianceHack(query: TQuery): unknown }['bivarianceHack']

export type ScopedRelationConstraint<TRelation extends RelationDefinition>
  = TRelation extends { readonly related: () => infer TReference }
    ? [NamedModelReferenceName<TReference>] extends [never]
      ? ScopedModelRelationConstraint<TRelation>
      : RelationConstraintCallback<ModelQueryBuilder<RelatedTableOfRelation<TRelation>>>
    : ScopedModelRelationConstraint<TRelation>

type ScopedModelRelationConstraint<TRelation extends RelationDefinition>
  = RelationConstraintCallback<ModelQueryBuilder<
    RelatedTableOfRelation<TRelation>,
    RelatedRelationsOfRelation<TRelation>,
    unknown,
    RelatedScopesOfRelation<TRelation>
  >>

export interface ScopedRelationDefinition {
  readonly constraint?: RelationConstraintDefinition
}

export type ModelDefinitionTable<TReference extends ModelDefinitionLike>
  = TReference extends { readonly definition: { readonly table: infer TTable extends TableDefinition } }
    ? TTable
    : TReference extends { readonly table: infer TTable extends TableDefinition }
      ? TTable
      : TableDefinition

type ModelEntityTable<TReference extends ModelDefinitionLike>
  = ModelDefinitionTable<ResolveModelDefinition<TReference>>

type PivotTableDefinition<TPivotTable extends string | TableDefinition>
  = TPivotTable extends string ? GeneratedSchemaTable<TPivotTable> : TPivotTable

export type PivotTableColumnName<TPivotTable extends string | TableDefinition>
  = Extract<keyof InferSelect<PivotTableDefinition<TPivotTable>>, string>

type IsUntypedPivotTable<TPivotTable extends string | TableDefinition>
  = string extends ModelWritableAttributeKey<PivotTableDefinition<TPivotTable>> ? true : false

type LiteralColumn<TColumn> = TColumn extends string ? string extends TColumn ? never : TColumn : never

type ReservedPivotColumn<TRelation>
  = TRelation extends { readonly kind: 'belongsToMany', readonly foreignPivotKey: infer TForeign, readonly relatedPivotKey: infer TRelatedKey }
    ? LiteralColumn<TForeign> | LiteralColumn<TRelatedKey>
    : TRelation extends { readonly foreignPivotKey: infer TForeign, readonly morphTypeColumn: infer TType, readonly morphIdColumn: infer TId }
      ? LiteralColumn<TForeign> | LiteralColumn<TType> | LiteralColumn<TId>
      : never

type DeclaredPivotColumn<TRelation>
  = TRelation extends { readonly pivotColumns: readonly (infer TColumn)[] } ? TColumn : string

type PivotUpdatePayloadOf<TRelation> = ModelUpdatePayload<PivotTableDefinition<PivotTableOfRelation<TRelation>>>

type WritablePivotColumn<TRelation>
  = Extract<keyof PivotUpdatePayloadOf<TRelation>, Exclude<DeclaredPivotColumn<TRelation>, ReservedPivotColumn<TRelation>>>

export type PivotAttributes<TRelation>
  = IsUntypedPivotTable<PivotTableOfRelation<TRelation>> extends true
    ? Record<string, unknown>
    : string extends DeclaredPivotColumn<TRelation>
      ? Omit<PivotUpdatePayloadOf<TRelation>, ReservedPivotColumn<TRelation>>
      : [WritablePivotColumn<TRelation>] extends [never]
          ? Record<string, never>
          : Pick<PivotUpdatePayloadOf<TRelation>, WritablePivotColumn<TRelation>>

export type PivotRelatedKey = string | number | bigint | boolean | Date | ArrayBufferView

export type PivotRelatedIds<TRelation>
  = IsUntypedPivotTable<PivotTableOfRelation<TRelation>> extends true
    ? unknown
    : PivotRelatedKey | readonly unknown[] | { readonly [id: string]: PivotAttributes<TRelation> | null | undefined } | null | undefined

export interface BelongsToRelationDefinition<TRelated extends ModelDefinitionLike = ModelDefinitionLike> extends ScopedRelationDefinition {
  readonly kind: 'belongsTo'
  readonly related: () => TRelated
  readonly foreignKey: string
  readonly ownerKey: string
}

export interface HasManyRelationDefinition<TRelated extends ModelDefinitionLike = ModelDefinitionLike> extends ScopedRelationDefinition {
  readonly kind: 'hasMany'
  readonly related: () => TRelated
  readonly foreignKey: string
  readonly localKey: string
}

export interface HasOneRelationDefinition<TRelated extends ModelDefinitionLike = ModelDefinitionLike> extends ScopedRelationDefinition {
  readonly kind: 'hasOne'
  readonly related: () => TRelated
  readonly foreignKey: string
  readonly localKey: string
}

export interface HasOneOfManyRelationDefinition<TRelated extends ModelDefinitionLike = ModelDefinitionLike> extends ScopedRelationDefinition {
  readonly kind: 'hasOneOfMany'
  readonly related: () => TRelated
  readonly foreignKey: string
  readonly localKey: string
  readonly aggregateColumn: string
  readonly aggregate: 'min' | 'max'
}

export interface MorphOneRelationDefinition<TRelated extends ModelDefinitionLike = ModelDefinitionLike> extends ScopedRelationDefinition {
  readonly kind: 'morphOne'
  readonly related: () => TRelated
  readonly morphName: string
  readonly morphTypeColumn: string
  readonly morphIdColumn: string
  readonly localKey: string
}

export interface MorphManyRelationDefinition<TRelated extends ModelDefinitionLike = ModelDefinitionLike> extends ScopedRelationDefinition {
  readonly kind: 'morphMany'
  readonly related: () => TRelated
  readonly morphName: string
  readonly morphTypeColumn: string
  readonly morphIdColumn: string
  readonly localKey: string
}

export interface MorphOneOfManyRelationDefinition<TRelated extends ModelDefinitionLike = ModelDefinitionLike> extends ScopedRelationDefinition {
  readonly kind: 'morphOneOfMany'
  readonly related: () => TRelated
  readonly morphName: string
  readonly morphTypeColumn: string
  readonly morphIdColumn: string
  readonly localKey: string
  readonly aggregateColumn: string
  readonly aggregate: 'min' | 'max'
}

export interface MorphToRelationDefinition<TTable extends TableDefinition = TableDefinition> extends ScopedRelationDefinition {
  readonly kind: 'morphTo'
  readonly morphName: string
  readonly morphTypeColumn: string
  readonly morphIdColumn: string
}

export interface BelongsToManyRelationDefinition<
  TRelated extends ModelDefinitionLike = ModelDefinitionLike,
  TPivotTable extends string | TableDefinition = string | TableDefinition,
> extends ScopedRelationDefinition, PivotRelationMethods<BelongsToManyRelationDefinition<TRelated, TPivotTable>, TPivotTable> {
  readonly kind: 'belongsToMany'
  readonly related: () => TRelated
  readonly pivotTable: TPivotTable
  readonly foreignPivotKey: string
  readonly relatedPivotKey: string
  readonly parentKey: string
  readonly relatedKey: string
  readonly pivotColumns: readonly PivotTableColumnName<TPivotTable>[]
  readonly pivotWheres: readonly PivotWhereDefinition[]
  readonly pivotOrderBy: readonly PivotOrderDefinition[]
  readonly pivotAccessor: string
  readonly pivotTimestamps?: boolean
  readonly pivotModel?: () => ModelDefinitionLike
}

export interface MorphToManyRelationDefinition<
  TRelated extends ModelDefinitionLike = ModelDefinitionLike,
  TPivotTable extends string | TableDefinition = string | TableDefinition,
> extends ScopedRelationDefinition, PivotRelationMethods<MorphToManyRelationDefinition<TRelated, TPivotTable>, TPivotTable> {
  readonly kind: 'morphToMany'
  readonly related: () => TRelated
  readonly pivotTable: TPivotTable
  readonly morphName: string
  readonly morphTypeColumn: string
  readonly morphIdColumn: string
  readonly foreignPivotKey: string
  readonly parentKey: string
  readonly relatedKey: string
  readonly pivotColumns: readonly PivotTableColumnName<TPivotTable>[]
  readonly pivotWheres: readonly PivotWhereDefinition[]
  readonly pivotOrderBy: readonly PivotOrderDefinition[]
  readonly pivotAccessor: string
  readonly pivotTimestamps?: boolean
  readonly pivotModel?: () => ModelDefinitionLike
}

export interface MorphedByManyRelationDefinition<
  TRelated extends ModelDefinitionLike = ModelDefinitionLike,
  TPivotTable extends string | TableDefinition = string | TableDefinition,
> extends ScopedRelationDefinition, PivotRelationMethods<MorphedByManyRelationDefinition<TRelated, TPivotTable>, TPivotTable> {
  readonly kind: 'morphedByMany'
  readonly related: () => TRelated
  readonly pivotTable: TPivotTable
  readonly morphName: string
  readonly morphTypeColumn: string
  readonly morphIdColumn: string
  readonly foreignPivotKey: string
  readonly parentKey: string
  readonly relatedKey: string
  readonly pivotColumns: readonly PivotTableColumnName<TPivotTable>[]
  readonly pivotWheres: readonly PivotWhereDefinition[]
  readonly pivotOrderBy: readonly PivotOrderDefinition[]
  readonly pivotAccessor: string
  readonly pivotTimestamps?: boolean
  readonly pivotModel?: () => ModelDefinitionLike
}

export interface PivotWhereDefinition {
  readonly column: string
  readonly operator: string
  readonly value: unknown
}

export interface PivotOrderDefinition {
  readonly column: string
  readonly direction: 'asc' | 'desc'
}

export type ConfiguredPivotRelation<
  TRelation,
  TPivotTable extends string | TableDefinition,
  TOverrides,
> = Omit<TRelation, keyof PivotRelationMethods<unknown> | keyof TOverrides>
  & TOverrides
  & PivotRelationMethods<Omit<TRelation, keyof PivotRelationMethods<unknown> | keyof TOverrides> & TOverrides, TPivotTable>

export type InitialPivotRelation<TRelation, TPivotTable extends string | TableDefinition, TKeys = unknown>
  = ConfiguredPivotRelation<TRelation, TPivotTable, {
    readonly pivotAccessor: 'pivot'
    readonly pivotModel: undefined
    readonly pivotColumns: readonly never[]
  } & TKeys>

type PivotColumnsOf<TRelation> = TRelation extends { readonly pivotColumns: readonly (infer TColumn)[] } ? TColumn : never

export interface PivotRelationMethods<
  TRelation,
  TPivotTable extends string | TableDefinition = string | TableDefinition,
> {
  withPivot<const TColumns extends readonly PivotTableColumnName<TPivotTable>[]>(
    ...columns: TColumns
  ): ConfiguredPivotRelation<TRelation, TPivotTable, { readonly pivotColumns: readonly (PivotColumnsOf<TRelation> | TColumns[number])[] }>
  withTimestamps(): ConfiguredPivotRelation<TRelation, TPivotTable, {
    readonly pivotTimestamps: true
    readonly pivotColumns: readonly (PivotColumnsOf<TRelation> | 'created_at' | 'updated_at')[]
  }>
  wherePivot(column: PivotTableColumnName<TPivotTable>, operator: unknown, value?: unknown): TRelation & PivotRelationMethods<TRelation, TPivotTable>
  orderByPivot(column: PivotTableColumnName<TPivotTable>, direction?: 'asc' | 'desc'): TRelation & PivotRelationMethods<TRelation, TPivotTable>
  as<const TAccessor extends string>(accessor: TAccessor): ConfiguredPivotRelation<TRelation, TPivotTable, { readonly pivotAccessor: TAccessor }>
  using<TModel extends ModelDefinitionLike>(model: () => TModel): ConfiguredPivotRelation<TRelation, TPivotTable, { readonly pivotModel: () => TModel }>
}

export interface HasOneThroughRelationDefinition<
  TRelated extends ModelDefinitionLike = ModelDefinitionLike,
  TThrough extends ModelDefinitionLike = ModelDefinitionLike,
> extends ScopedRelationDefinition {
  readonly kind: 'hasOneThrough'
  readonly related: () => TRelated
  readonly through: () => TThrough
  readonly firstKey: string
  readonly secondKey: string
  readonly localKey: string
  readonly secondLocalKey: string
}

export interface HasManyThroughRelationDefinition<
  TRelated extends ModelDefinitionLike = ModelDefinitionLike,
  TThrough extends ModelDefinitionLike = ModelDefinitionLike,
> extends ScopedRelationDefinition {
  readonly kind: 'hasManyThrough'
  readonly related: () => TRelated
  readonly through: () => TThrough
  readonly firstKey: string
  readonly secondKey: string
  readonly localKey: string
  readonly secondLocalKey: string
}

export type RelationDefinition
  = | BelongsToRelationDefinition
    | HasManyRelationDefinition
    | HasOneRelationDefinition
    | HasOneOfManyRelationDefinition
    | MorphOneRelationDefinition
    | MorphManyRelationDefinition
    | MorphOneOfManyRelationDefinition
    | MorphToRelationDefinition
    | BelongsToManyRelationDefinition
    | MorphToManyRelationDefinition
    | MorphedByManyRelationDefinition
    | HasOneThroughRelationDefinition
    | HasManyThroughRelationDefinition

type RelatedWriteEntity<TReference extends ModelDefinitionLike>
  = Entity<ModelEntityTable<TReference>>

/**
 * Methods available on BelongsTo relations when called as a method (e.g., post.category())
 */
export interface BelongsToRelationMethods<TRelated> {
  associate(related: TRelated | null): void
  dissociate(): void
}

/**
 * Methods available on HasOne/HasOneThrough relations when called as a method
 */
export interface HasOneRelationMethods<TRelated, TValues = Record<string, unknown>> {
  create(values: TValues): Promise<TRelated>
  save(related: TRelated): Promise<TRelated>
}

/**
 * Methods available on HasMany/HasManyThrough relations when called as a method
 */
export interface HasManyRelationMethods<TRelated, TValues = Record<string, unknown>> {
  create(values: TValues): Promise<TRelated>
  createMany(values: readonly TValues[]): Promise<TRelated[]>
  save(related: TRelated): Promise<TRelated>
  saveMany(related: readonly TRelated[]): Promise<TRelated[]>
}

/**
 * Methods available on BelongsToMany relations when called as a method (e.g., post.tags())
 */
export interface BelongsToManyRelationMethods<TRelated, TPivot = Record<string, unknown>, TValues = Record<string, unknown>, TIds = unknown> {
  attach(ids: TIds, attributes?: TPivot): Promise<void>
  detach(ids?: unknown | readonly unknown[]): Promise<number>
  sync(ids: TIds): Promise<{ attached: unknown[], detached: unknown[], updated: unknown[] }>
  toggle(ids: TIds): Promise<{ attached: unknown[], detached: unknown[] }>
  updateExistingPivot(id: unknown, attributes: TPivot): Promise<number>
  create(values: TValues): Promise<TRelated>
  save(related: TRelated): Promise<TRelated>
}

/**
 * Converts a RelationDefinition to its corresponding methods type
 */
export type RelationMethodsOf<TRelation extends RelationDefinition>
  = TRelation extends BelongsToRelationDefinition<infer TRelated>
    ? BelongsToRelationMethods<RelatedWriteEntity<TRelated>>
    : TRelation extends HasOneRelationDefinition<infer TRelated>
      ? HasOneRelationMethods<RelatedWriteEntity<TRelated>, ModelInsertPayload<ModelDefinitionTable<TRelated>>>
      : TRelation extends HasOneOfManyRelationDefinition<infer TRelated>
        ? HasOneRelationMethods<RelatedWriteEntity<TRelated>, ModelInsertPayload<ModelDefinitionTable<TRelated>>>
        : TRelation extends HasManyRelationDefinition<infer TRelated>
          ? HasManyRelationMethods<RelatedWriteEntity<TRelated>, ModelInsertPayload<ModelDefinitionTable<TRelated>>>
          : TRelation extends HasOneThroughRelationDefinition<infer TRelated>
            ? HasOneRelationMethods<RelatedWriteEntity<TRelated>, ModelInsertPayload<ModelDefinitionTable<TRelated>>>
            : TRelation extends HasManyThroughRelationDefinition<infer TRelated>
              ? HasManyRelationMethods<RelatedWriteEntity<TRelated>, ModelInsertPayload<ModelDefinitionTable<TRelated>>>
              : TRelation extends BelongsToManyRelationDefinition<infer TRelated>
                ? BelongsToManyRelationMethods<RelatedWriteEntity<TRelated>, PivotAttributes<TRelation>, ModelInsertPayload<ModelDefinitionTable<TRelated>>, PivotRelatedIds<TRelation>>
                : TRelation extends MorphOneRelationDefinition<infer TRelated>
                  ? HasOneRelationMethods<RelatedWriteEntity<TRelated>, ModelInsertPayload<ModelDefinitionTable<TRelated>>>
                  : TRelation extends MorphOneOfManyRelationDefinition<infer TRelated>
                    ? HasOneRelationMethods<RelatedWriteEntity<TRelated>, ModelInsertPayload<ModelDefinitionTable<TRelated>>>
                    : TRelation extends MorphManyRelationDefinition<infer TRelated>
                      ? HasManyRelationMethods<RelatedWriteEntity<TRelated>, ModelInsertPayload<ModelDefinitionTable<TRelated>>>
                      : TRelation extends MorphToManyRelationDefinition<infer TRelated>
                      ? BelongsToManyRelationMethods<RelatedWriteEntity<TRelated>, PivotAttributes<TRelation>, ModelInsertPayload<ModelDefinitionTable<TRelated>>, PivotRelatedIds<TRelation>>
                      : TRelation extends MorphedByManyRelationDefinition<infer TRelated>
                        ? BelongsToManyRelationMethods<RelatedWriteEntity<TRelated>, PivotAttributes<TRelation>, ModelInsertPayload<ModelDefinitionTable<TRelated>>, PivotRelatedIds<TRelation>>
                        : never

export interface RelationMap {
  readonly [key: string]: RelationDefinition
}

export type ModelRelationName<TRelations extends RelationMap = RelationMap> = Extract<keyof TRelations, string>
export type ModelRelationPath<TRelations extends RelationMap = RelationMap>
  = InternalRelationPath<TRelations, 15>

type InternalRelationPath<TRelations extends RelationMap, TDepth extends number>
  = | ModelRelationName<TRelations>
    | NestedRelationPath<TRelations, TDepth>

type Prev = [never, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]

type NestedRelationPath<TRelations extends RelationMap, TDepth extends number>
  = TDepth extends 0
    ? never
    : string extends ModelRelationName<TRelations>
      ? `${string}.${string}`
      : {
          [K in ModelRelationName<TRelations>]:
            TRelations[K] extends { readonly kind: 'morphTo' }
              ? `${K}.${string}`
              : TRelations[K] extends { readonly related: () => infer TRef }
                ? [NamedModelReferenceName<TRef>] extends [never]
                    ? `${K}.${InternalRelationPath<RelatedRelationsOfDefinition<TRef>, Prev[TDepth]>}`
                    : `${K}.${string}`
                : never
        }[ModelRelationName<TRelations>]

export type RelatedTableOfRelation<TRelation extends RelationDefinition>
  = TRelation extends { readonly related: () => infer TReference extends ModelDefinitionLike }
    ? ModelDefinitionTable<TReference>
    : TableDefinition

export type RelatedColumnNameOfRelation<TRelation extends RelationDefinition>
  = ModelAttributeKey<RelatedTableOfRelation<TRelation>>

type Whitespace
  = ' ' | '\t' | '\n' | '\v' | '\f' | '\r' | ' ' | ' ' | ' ' | ' ' | ' ' | ' '
    | ' ' | ' ' | ' ' | ' ' | ' ' | ' ' | ' ' | ' ' | ' ' | ' '
    | ' ' | '　' | '﻿'

type TrimStart<TValue extends string>
  = TValue extends `${Whitespace}${infer TRest}` ? TrimStart<TRest> : TValue

type TrimEnd<TValue extends string>
  = TValue extends `${infer TRest}${Whitespace}` ? TrimEnd<TRest> : TValue

type FirstAggregateWord<TValue extends string, TWord extends string = ''>
  = TValue extends `${infer TChar}${infer TRest}`
    ? TChar extends Whitespace
      ? [TWord, TRest]
      : FirstAggregateWord<TRest, `${TWord}${TChar}`>
    : [TWord, '']

type FirstAggregateAlias<TValue extends string, TAlias extends string = ''>
  = TValue extends `${Whitespace}${'as' | 'AS' | 'As' | 'aS'}${Whitespace}${string}` ? TrimEnd<TAlias>
    : TValue extends `${infer TChar}${infer TRest}` ? FirstAggregateAlias<TRest, `${TAlias}${TChar}`>
      : `${TAlias}${TValue}`

export type AggregateKeyParts<TKey extends string>
  = TrimStart<TKey> extends infer TTrimmed extends string
    ? FirstAggregateWord<TTrimmed> extends [infer TRelation extends string, infer TRest extends string]
      ? FirstAggregateWord<TrimStart<TRest>> extends [infer TKeyword extends string, infer TTail extends string]
        ? Lowercase<TKeyword> extends 'as'
          ? TrimEnd<FirstAggregateAlias<TrimStart<TTail>>> extends infer TAlias extends string
            ? TAlias extends ''
              ? { readonly relation: TrimEnd<TTrimmed> }
              : { readonly relation: TRelation, readonly alias: TAlias }
            : never
          : { readonly relation: TrimEnd<TTrimmed> }
        : never
      : never
    : never

declare const aggregateAttributes: unique symbol

type AggregateState<TAttributes> = {
  readonly [aggregateAttributes]: () => TAttributes
}

type AggregateAttributes<TLoaded>
  = TLoaded extends AggregateState<infer TAttributes> ? TAttributes : unknown

export type ModelOrderColumn<TTable extends TableDefinition, TLoaded> = ModelColumnName<TTable> | (keyof AggregateAttributes<TLoaded> & string)

type MergeAggregateAttributes<TPrevious, TNext>
  = TPrevious extends unknown
    ? TNext extends object ? {
        [K in keyof TPrevious | keyof TNext]: K extends keyof TNext
          ? K extends keyof TPrevious
            ? object extends Pick<TNext, K> ? TPrevious[K] | TNext[K] : TNext[K]
            : TNext[K]
          : K extends keyof TPrevious ? TPrevious[K] : never
      } : TPrevious
    : never

type AggregateAttributeKeys<TAttributes> = TAttributes extends unknown ? keyof TAttributes : never

type OptionalAggregateAttributes<TAttributes> = {
  readonly [K in AggregateAttributeKeys<TAttributes>]?: TAttributes extends Record<K, infer TValue> ? TValue
    : K extends keyof TAttributes ? TAttributes[K] : never
}

export type WithAggregateAttributes<TLoaded, TAttributes>
  = LoadedRelations<TLoaded> & AggregateState<MergeAggregateAttributes<AggregateAttributes<TLoaded>, TAttributes>>

type ModelAttributesWithAggregates<TRecord, TAttributes>
  = {
      [K in keyof TRecord]: K extends keyof TAttributes ? TRecord[K] | Exclude<TAttributes[K], undefined> : TRecord[K]
    } & Omit<TAttributes, string extends keyof TRecord ? never : keyof TRecord>

export type ModelAttributeSnapshot<TTable extends TableDefinition, TModel>
  = TModel extends AggregateState<infer TAttributes>
    ? ModelAttributesWithAggregates<ModelRecord<TTable>, OptionalAggregateAttributes<TAttributes>>
    : ModelRecord<TTable>

type AggregateStateIfPresent<TAttributes>
  = [AggregateAttributeKeys<TAttributes>] extends [never]
    ? unknown
    : AggregateState<TAttributes>

export type ModelWithAggregateAttributes<TModel, TAttributes>
  = TModel extends { toAttributes(): object }
    ? TModel & AggregateStateIfPresent<MergeAggregateAttributes<AggregateAttributes<TModel>, TAttributes>>
    : TModel

type LoadedRelations<TLoaded>
  = typeof aggregateAttributes extends keyof TLoaded ? Omit<TLoaded, typeof aggregateAttributes> : TLoaded

export type AggregateRelationName<TKey extends string>
  = TKey extends string
    ? AggregateKeyParts<TKey> extends { readonly relation: infer TRelation extends string } ? TRelation : never
    : never

export type AggregateRelationConstraintMap<TRelations extends RelationMap, TKey extends string> = {
  readonly [K in TKey | AggregateRelationName<TKey> | `${AggregateRelationName<TKey>} as ${string}`]?: RelationConstraintFor<TRelations, AggregateRelationName<K>>
}

export type AggregateRelatedColumnNameOfKeys<TRelations extends RelationMap, TKey extends string>
  = [TKey] extends [never]
    ? Extract<RelatedColumnNameOfRelation<TRelations[ModelRelationName<TRelations>]>, string>
    : [Exclude<AggregateRelationName<TKey>, ModelRelationName<TRelations>>] extends [never]
      ? Extract<RelatedColumnNameOfRelation<TRelations[Extract<AggregateRelationName<TKey>, ModelRelationName<TRelations>>]>, string>
      : never

export type RelatedColumnNameForRelationPath<
  TRelations extends RelationMap,
  TRelationPath extends ModelRelationPath<TRelations>,
> = ModelAttributeKey<RelatedTableOfPath<TRelations, TRelationPath>>

// ---------------------------------------------------------------------------
// Eager-load type resolution
// ---------------------------------------------------------------------------

export type RelationConstraintFor<TRelations extends RelationMap, TPath extends string>
  = (query: RelationQueryBuilderOfPath<TRelations, TPath>) => void

export type RelationConstraintRecord<TRelations extends RelationMap> = Readonly<
  Partial<Record<ModelRelationPath<TRelations>, RelationConstraintDefinition>>
>

export type RelationConstraintMap<TRelations extends RelationMap> = {
  readonly [TPath in ModelRelationPath<TRelations>]?: RelationConstraintFor<TRelations, TPath>
}

export type RelationNameConstraintMap<TRelations extends RelationMap> = {
  readonly [TName in ModelRelationName<TRelations>]?: RelationConstraintFor<TRelations, TName>
}

export type RelationNameConstraintRecord<TRelations extends RelationMap> = Readonly<
  Partial<Record<ModelRelationName<TRelations>, RelationConstraintDefinition>>
>

export type RelationNameConstraintMapGuarded<
  TRelations extends RelationMap,
  TConstraints,
> = RelationNameConstraintMap<TRelations> & (keyof TConstraints extends ModelRelationName<TRelations> ? RelationNameConstraintMap<TRelations> : never)

export type RelationConstraintMapGuarded<
  TRelations extends RelationMap,
  TConstraints,
> = RelationConstraintMap<TRelations> & (keyof TConstraints extends ModelRelationPath<TRelations> ? RelationConstraintMap<TRelations> : never)

/**
 * Extracts the RelationMap from a related model definition referenced by a
 * relation. This enables recursive type resolution for nested eager loads
 * like `'posts.comments'`.
 */
export type RelatedRelationsOfDefinition<TRef> = ModelRelationsOf<ResolveModelDefinition<TRef>>

type ModelRelationsOf<TRef>
  = TRef extends { readonly relations: infer R extends RelationMap } ? R
    : TRef extends { readonly definition: { readonly relations: infer R extends RelationMap } } ? R
      : RelationMap

export type RelatedRelationsOfRelation<TRelation extends RelationDefinition>
  = TRelation extends { readonly related: () => infer TRef }
    ? RelatedRelationsOfDefinition<TRef>
    : RelationMap

export type RelatedScopesOfDefinition<TRef> = ModelScopesOf<ResolveModelDefinition<TRef>>

type ModelScopesOf<TRef>
  = TRef extends { readonly scopes: infer S extends ModelScopesDefinition } ? S
    : TRef extends { readonly definition: { readonly scopes: infer S extends ModelScopesDefinition } } ? S
      : EmptyScopeMap

export type RelatedScopesOfRelation<TRelation extends RelationDefinition>
  = TRelation extends { readonly related: () => infer TRef }
    ? RelatedScopesOfDefinition<TRef>
    : EmptyScopeMap

type RelationOfPath<TRelations extends RelationMap, TPath extends string>
  = string extends TPath
    ? never
    : TPath extends `${infer TRoot}.${infer TRest}`
      ? TRoot extends keyof TRelations & string
        ? TRelations[TRoot] extends { readonly kind: 'morphTo' }
          ? never
          : RelationOfPath<RelatedRelationsOfRelation<TRelations[TRoot]>, TRest>
        : never
      : TPath extends keyof TRelations & string
        ? TRelations[TPath]
        : never

export type RelatedTableOfPath<TRelations extends RelationMap, TPath extends string>
  = [RelationOfPath<TRelations, TPath>] extends [never]
    ? TableDefinition
    : RelationOfPath<TRelations, TPath> extends infer TRelation extends RelationDefinition
      ? RelatedTableOfRelation<TRelation>
      : TableDefinition

export type RelatedRelationsOfPath<TRelations extends RelationMap, TPath extends string>
  = [RelationOfPath<TRelations, TPath>] extends [never]
    ? RelationMap
    : RelationOfPath<TRelations, TPath> extends infer TRelation extends RelationDefinition
      ? RelatedRelationsOfRelation<TRelation>
      : RelationMap

export type RelatedScopesOfPath<TRelations extends RelationMap, TPath extends string>
  = [RelationOfPath<TRelations, TPath>] extends [never]
    ? EmptyScopeMap
    : RelationOfPath<TRelations, TPath> extends infer TRelation extends RelationDefinition
      ? RelatedScopesOfRelation<TRelation>
      : EmptyScopeMap

export type RelationQueryBuilderOfPath<TRelations extends RelationMap, TPath extends string>
  = ModelQueryBuilder<
    RelatedTableOfPath<TRelations, TPath>,
    RelatedRelationsOfPath<TRelations, TPath>,
    unknown,
    RelatedScopesOfPath<TRelations, TPath>
  >

/** True for relation kinds that resolve to an array of entities. */
type IsToManyRelation<TRelation extends RelationDefinition>
  = TRelation extends { readonly kind: 'hasMany' | 'belongsToMany' | 'morphMany' | 'morphToMany' | 'morphedByMany' | 'hasManyThrough' }
    ? true
    : false

/** Resolves a single (non-nested) relation to its typed entity shape. */
type PivotRecordOfRelation<TRelation>
  = TRelation extends { readonly pivotModel: () => infer TModel extends ModelDefinitionLike }
    ? Entity<ModelDefinitionTable<TModel>, RelatedRelationsOfDefinition<TModel>>
    : TRelation extends { readonly pivotTable: infer TPivotTable extends string | TableDefinition }
      ? InferSelect<ModelCastedTable<
        TPivotTable extends string ? GeneratedSchemaTable<TPivotTable> : TPivotTable,
        EmptyModelCastMap,
        TRelation extends { readonly pivotTimestamps: true } ? 'created_at' | 'updated_at' : never
      >>
      : Record<never, never>

type LoadedPivotOfRelation<TRelation>
  = TRelation extends { readonly pivotAccessor: infer TAccessor extends string }
    ? string extends TAccessor ? Record<never, never> : { readonly [K in TAccessor]: PivotRecordOfRelation<TRelation> }
    : Record<never, never>

type RelatedEntityTable<TRelation extends RelationDefinition>
  = TRelation extends { readonly related: () => infer TReference extends ModelDefinitionLike }
    ? ModelEntityTable<TReference>
    : TableDefinition

export type OwnerRelationQuery<TRelation extends RelationDefinition> = ModelQueryBuilder<
  RelatedEntityTable<TRelation>, RelatedRelationsOfRelation<TRelation>, LoadedPivotOfRelation<TRelation>, RelatedScopesOfRelation<TRelation>
>

type WithRelatedEntityExtensions<TRelation extends RelationDefinition, TEntity>
  = TRelation extends { readonly related: () => infer TReference }
    ? ResolveModelDefinition<TReference> extends { hydrate(row: never): infer THydrated }
      ? Exclude<keyof Awaited<THydrated>, keyof Entity<RelatedEntityTable<TRelation>, RelatedRelationsOfRelation<TRelation>>> extends infer TKey
        ? [TKey] extends [never]
          ? TEntity
          : TEntity & Pick<Awaited<THydrated>, Extract<TKey, keyof Awaited<THydrated>>>
        : TEntity
      : TEntity
    : TEntity

type ResolveRelationEntity<TRelation extends RelationDefinition>
  = WithRelatedEntityExtensions<TRelation,
    TRelation extends { readonly pivotAccessor: string }
      ? Entity<RelatedEntityTable<TRelation>, RelatedRelationsOfRelation<TRelation>> & LoadedPivotOfRelation<TRelation>
      : Entity<RelatedEntityTable<TRelation>, RelatedRelationsOfRelation<TRelation>>
  >

type ResolveNestedRelationEntity<TRelation extends RelationDefinition, TLoaded>
  = WithRelatedEntityExtensions<TRelation, EntityWithLoaded<
    RelatedEntityTable<TRelation>,
    RelatedRelationsOfRelation<TRelation>,
    TLoaded & LoadedPivotOfRelation<TRelation>
  >>

/**
 * Wraps a base entity type in the correct cardinality for a relation:
 * - to-many  → `TEntity[]`
 * - to-one   → `TEntity | null`
 */
type WrapRelationCardinality<TRelation extends RelationDefinition, TEntity>
  = IsToManyRelation<TRelation> extends true ? TEntity[] : TEntity | null

/**
 * Recursively resolves a dot-separated eager-load path against a RelationMap.
 *
 * - `'posts'`            → `{ posts: Entity<PostsTable>[] }`
 * - `'posts.comments'`   → `{ posts: (Entity<PostsTable> & { comments: Entity<CommentsTable>[] })[] }`
 * - `'profile'`          → `{ profile: Entity<ProfileTable> | null }`
 *
 * Depth is bounded by TS's recursion limit (~25), but real-world nesting
 * rarely exceeds 3-4 levels.
 */
export type ResolveEagerLoadPath<TRelations extends RelationMap, TPath extends string>
  = string extends TPath
    ? unknown
    : TPath extends `${infer TRoot}.${infer TRest}`
      ? TRoot extends keyof TRelations & string
        ? TRelations[TRoot] extends { readonly kind: 'morphTo' }
          ? {
              readonly [K in TRoot]: WrapRelationCardinality<
                TRelations[TRoot],
                ResolveRelationEntity<TRelations[TRoot]>
              >
            }
          : {
              readonly [K in TRoot]: WrapRelationCardinality<
                TRelations[TRoot],
                ResolveNestedRelationEntity<
                  TRelations[TRoot],
                  ResolveEagerLoadPath<RelatedRelationsOfRelation<TRelations[TRoot]>, TRest>
                >
              >
            }
        : never
      : TPath extends keyof TRelations & string
        ? {
            readonly [K in TPath]: WrapRelationCardinality<
              TRelations[TPath],
              ResolveRelationEntity<TRelations[TPath]>
            >
          }
        : never

/**
 * Merges multiple eager-load paths into a single intersection type.
 * Used by `with()` and `load()` to accumulate loaded relation shapes.
 */
export type ResolveEagerLoads<
  TRelations extends RelationMap,
  TPaths extends readonly string[],
> = TPaths extends readonly []
  ? unknown
  : TPaths extends readonly [infer TFirst extends string, ...infer TRest extends readonly string[]]
    ? ResolveEagerLoadPath<TRelations, TFirst> & ResolveEagerLoads<TRelations, TRest>
    : ResolveEagerLoadUnion<TRelations, TPaths[number]>

/**
 * Converts a union to an intersection via distributive conditional types.
 * `A | B` → `A & B`
 */
type UnionToIntersection<TUnion>
  = (TUnion extends unknown ? (x: TUnion) => void : never) extends (x: infer TIntersection) => void
    ? TIntersection
    : never

/**
 * Resolves a union of eager-load paths into an intersection of their
 * resolved shapes. Used by the object-form `with()` overload where
 * the paths come from `keyof TMap` (a union, not a tuple).
 */
export type ResolveEagerLoadUnion<
  TRelations extends RelationMap,
  TPaths extends string,
> = UnionToIntersection<
  TPaths extends unknown ? ResolveEagerLoadPath<TRelations, TPaths> : never
>

/**
 * Recursively converts an eager-loaded shape from entity types to their
 * serialized (JSON) form. Replaces `Entity<T>` with `ModelRecord<T>` and
 * recurses into nested loaded relations.
 *
 * - `Entity<T>[]`        → `ModelRecord<T>[]`
 * - `Entity<T> | null`   → `ModelRecord<T> | null`
 * - `Entity<T> & { r: Entity<U>[] }` → `ModelRecord<T> & { r: ModelRecord<U>[] }`
 */
type SerializeLoadedValue<TValue>
  = TValue extends readonly (infer TItem)[]
    ? SerializeLoadedValue<TItem>[]
    : TValue extends null
      ? null
      : TValue extends Entity<infer TTable, infer TRelations>
        ? ReturnType<TValue['toJSON']> & SerializeLoaded<Omit<TValue, keyof Entity<TTable, TRelations>>>
        : TValue extends { toJSON(): infer TSerialized }
          ? TSerialized
          : TValue

export type SerializeLoaded<TLoaded>
  = unknown extends TLoaded
    ? unknown
    : { readonly [K in keyof TLoaded as TLoaded[K] extends (...args: never[]) => unknown ? never : K]: SerializeLoadedValue<TLoaded[K]> }

/**
 * The serialized (JSON) form of an entity with eager-loaded relations.
 * This is the return type of `toJSON()` when called on an entity that
 * has loaded relations via `with()` or `load()`.
 */
export type SerializedEntityWithLoaded<
  TTable extends TableDefinition,
  TLoaded,
> = ModelRecord<TTable> & SerializeLoaded<LoadedRelations<TLoaded>>

/**
 * The entity type returned by terminal query methods when eager loads
 * have been accumulated via `with()`.
 */
export type EntityWithLoaded<
  TTable extends TableDefinition,
  TRelations extends RelationMap,
  TLoaded,
> = ModelBase<TTable, TRelations>
  & Omit<ModelRelationMethods<TRelations>, Extract<keyof TLoaded, string>>
  & LoadedRelations<TLoaded>
  & { toJSON(): SerializedEntityWithLoaded<TTable, TLoaded> }
  & AggregateStateIfPresent<AggregateAttributes<TLoaded>>

export type PivotTableOfRelation<TRelation>
  = TRelation extends { readonly pivotTable: infer TPivotTable extends string | TableDefinition }
    ? TPivotTable
    : string

export type PivotColumnNameOfRelation<TRelation extends RelationDefinition>
  = PivotTableColumnName<PivotTableOfRelation<TRelation>>

type NamedRelation<TRelations extends RelationMap, TName extends string>
  = TName extends keyof TRelations ? TRelations[TName] : RelationDefinition

export type PivotAttributesOfRelation<TRelations extends RelationMap, TName extends string>
  = PivotAttributes<NamedRelation<TRelations, TName>>

export type PivotRelatedIdsOfRelation<TRelations extends RelationMap, TName extends string>
  = PivotRelatedIds<NamedRelation<TRelations, TName>>

export type EmptyScopeMap = Record<never, never>
export type ModelScopesDefinition = Readonly<Record<string, unknown>>

export type ModelLifecycleEventName
  = | 'retrieved'
    | 'creating'
    | 'created'
    | 'updating'
    | 'updated'
    | 'saving'
    | 'saved'
    | 'deleting'
    | 'trashed'
    | 'forceDeleting'
    | 'forceDeleted'
    | 'restoring'
    | 'restored'
    | 'deleted'
    | 'replicating'

export type ModelLifecycleEventHandler<
  TTable extends TableDefinition = TableDefinition,
  TRelations extends RelationMap = RelationMap,
> = { bivarianceHack(entity: Entity<TTable, TRelations>): unknown | Promise<unknown> }['bivarianceHack']
export type BuiltInCastName
  = | 'boolean'
    | 'number'
    | 'string'
    | 'json'
    | 'date'
    | 'datetime'
    | 'timestamp'
    | 'vector'
export type BuiltInCastString = BuiltInCastName | `${BuiltInCastName}:${string}`
export type UniqueIdTraitKind = 'uuid' | 'ulid' | 'snowflake' | 'custom'
export type RelationAggregateKind = 'count' | 'exists' | 'sum' | 'avg' | 'min' | 'max'
export interface EnumCastDefinition {
  readonly kind: 'enum'
  readonly enumObject: Readonly<Record<string, string | number>>
  readonly values: readonly (string | number)[]
}
export interface CastableDefinition {
  castUsing(): ModelCastDefinition
}
export type ModelCastDefinition = BuiltInCastString | EnumCastDefinition | CastableDefinition | {
  get?: (value: unknown) => unknown
  set?: (value: unknown) => unknown
}
export type ModelCastMap = Readonly<Record<string, ModelCastDefinition>>
export type EmptyModelCastMap = Record<never, never>

type BuiltInCastValues = {
  readonly boolean: boolean
  readonly number: number
  readonly string: string
  readonly date: Date
  readonly datetime: Date
  readonly timestamp: Date
  readonly vector: VectorValue
}

type BuiltInCastNameOf<TCast> = TCast extends `${infer TName extends BuiltInCastName}:${string}`
  ? TName
  : TCast extends BuiltInCastName ? TCast : never

type JsonCastValue<TColumnValue> = [TColumnValue] extends [string] ? unknown : TColumnValue

type CastValue<TCastName, TColumnValue>
  = [TCastName] extends [never] ? TColumnValue
    : TCastName extends 'json' ? JsonCastValue<TColumnValue>
      : TCastName extends keyof BuiltInCastValues ? BuiltInCastValues[TCastName] : TColumnValue

type CastedColumn<TColumn extends AnyColumnDefinition, TCast>
  = TColumn extends ColumnDefinition<infer TValue, infer TNullable, infer THasDefault, infer TGenerated, infer TPrimaryKey, infer TComputed>
    ? ColumnDefinition<CastValue<BuiltInCastNameOf<TCast>, TValue>, TNullable, THasDefault, TGenerated, TPrimaryKey, TComputed, TColumn['kind']>
    : never

type CastedColumns<TColumns extends TableColumnsShape, TCasts extends ModelCastMap> = {
  [K in keyof TColumns]: CastedColumn<TColumns[K], K extends keyof TCasts ? TCasts[K] : never>
}

type CastedTable<TTable extends TableDefinition, TCasts extends ModelCastMap>
  = [Extract<keyof TCasts, keyof TTable['columns']>] extends [never] ? TTable
    : Omit<TTable, 'columns'> & { readonly columns: CastedColumns<TTable['columns'], TCasts> }

type KnownCasts<TCasts extends ModelCastMap> = string extends keyof TCasts ? EmptyModelCastMap : TCasts

type ColumnValueOf<TColumn> = TColumn extends ColumnDefinition<infer TValue, boolean, boolean, boolean, boolean, boolean> ? TValue : never

type ModelDateCasts<TTable extends TableDefinition, TDateColumns extends string, TCasts extends ModelCastMap> = {
  readonly [K in Extract<Exclude<TDateColumns, keyof KnownCasts<TCasts>>, keyof TTable['columns']> as string extends ColumnValueOf<TTable['columns'][K]> ? K : never]: 'datetime'
}

export type ModelCastedTable<TTable extends TableDefinition, TCasts extends ModelCastMap, TDateColumns extends string = never>
  = ModelTableWithSerialization<TTable, TCasts, TDateColumns>

type FormattedDateCast = `${'date' | 'datetime' | 'timestamp'}:${string}`

type FormattedDateCasts<TCasts> = {
  [K in keyof TCasts as Extract<TCasts[K], FormattedDateCast> extends never ? never : K]: TCasts[K]
}

export type ModelSerializationOptions = Pick<DefineModelOptions, 'accessors' | 'serializeDate'>

type SerializationAccessors<TOptions extends ModelSerializationOptions>
  = TOptions extends { readonly accessors: infer TAccessors }
    ? string extends keyof TAccessors ? Partial<TAccessors> : TAccessors
    : TOptions extends { readonly accessors?: infer TAccessors } ? Partial<TAccessors> : object

type DateSerializerOutput<TSerializer>
  = TSerializer extends ModelDateSerializer ? ReturnType<TSerializer> : Date

type SerializedDate<TCast, TDefault>
  = TCast extends `${'date' | 'datetime' | 'timestamp'}:${infer TFormat}`
    ? string extends TFormat ? string | number | TDefault
      : SerializedDateFormat<TrimStart<TrimEnd<TFormat>>, TDefault>
    : TDefault

type SerializedDateFormat<TFormat, TDefault> = TFormat extends '' ? TDefault : TFormat extends 'unix' ? number : string

type SerializedAttributeValue<TValue, TCast, TDate>
  = TValue extends Date ? SerializedDate<TCast, TDate> : TValue

type AccessorValue<TAccessor, TDefault>
  = TAccessor extends ModelAccessor ? ReturnType<TAccessor> : TDefault

type SerializedAttributeRecord<TRecord, TCasts, TAccessors, TDate> = {
  [K in keyof TRecord | (string extends keyof TAccessors ? never : keyof TAccessors)]?: SerializedAttributeValue<
    K extends keyof TAccessors
      ? AccessorValue<TAccessors[K], K extends keyof TRecord ? TRecord[K] : undefined>
      : K extends keyof TRecord ? TRecord[K] : never,
    K extends keyof TCasts ? TCasts[K] : undefined,
    TDate
  >
}

export type ModelTableWithSerialization<
  TTable extends TableDefinition,
  TCasts extends ModelCastMap,
  TDateColumns extends string,
  TSerialization extends ModelSerializationOptions = EmptyModelCastMap,
> = WithSerializedAttributes<
  CastedTable<TTable, KnownCasts<TCasts> & ModelDateCasts<TTable, TDateColumns, TCasts>>,
  FormattedDateCasts<KnownCasts<TCasts>>,
  TSerialization
>

type WithSerializedAttributes<TTable extends TableDefinition, TCasts, TOptions extends ModelSerializationOptions>
  = [keyof TCasts | Extract<keyof TOptions, keyof ModelSerializationOptions>] extends [never]
    ? TTable
    : TTable & {
      readonly '~modelSerialization'?: {
        readonly casts: TCasts
        readonly accessors: SerializationAccessors<TOptions>
        readonly date: 'serializeDate' extends keyof TOptions ? DateSerializerOutput<TOptions['serializeDate']> : Date
      }
    }

type SerializeModelRecord<TTable extends TableDefinition, TRecord>
  = TTable extends { readonly '~modelSerialization'?: { casts: infer TCasts, accessors: infer TAccessors, date: infer TDate } }
    ? SerializedAttributeRecord<TRecord, TCasts, TAccessors, TDate>
    : Partial<TRecord>

export type ModelSerializedAttributes<TTable extends TableDefinition, TModel>
  = SerializeModelRecord<TTable, ModelAttributeSnapshot<TTable, TModel>>

export interface ModelDateOptions {
  readonly timestamps?: boolean
  readonly createdAtColumn?: string
  readonly updatedAtColumn?: string
  readonly softDeletes?: boolean
  readonly deletedAtColumn?: string
}

export type EmptyModelDateOptions = Record<never, never>

type TimestampColumns<TOptions extends ModelDateOptions>
  = TOptions extends { readonly timestamps: false } ? never
    : | (TOptions extends { readonly createdAtColumn: infer TColumn extends string } ? TColumn : 'created_at')
      | (TOptions extends { readonly updatedAtColumn: infer TColumn extends string } ? TColumn : 'updated_at')

type SoftDeleteColumn<TOptions extends ModelDateOptions>
  = TOptions extends { readonly softDeletes: true }
    ? TOptions extends { readonly deletedAtColumn: infer TColumn extends string } ? TColumn : 'deleted_at'
    : never

export type ModelDateColumns<TOptions extends ModelDateOptions> = TimestampColumns<TOptions> | SoftDeleteColumn<TOptions>

export type ModelAccessor = (value: unknown, entity: AnyEntity) => unknown
export type ModelMutator = (value: unknown, entity?: AnyEntity) => unknown
export type ModelDateSerializer = (value: Date) => unknown
export type ModelCollectionFactory<
  TTable extends TableDefinition = TableDefinition,
  TRelations extends RelationMap = RelationMap,
> = <TItem extends Entity<TTable, TRelations>>(items: readonly TItem[]) => ModelCollection<TTable, TRelations, TItem>
export type ModelPrunableDefinition<
  TTable extends TableDefinition = TableDefinition,
  TRelations extends RelationMap = RelationMap,
> = (query: ModelQueryBuilder<TTable, TRelations>) => unknown

export interface UniqueIdTrait<TTable extends TableDefinition = TableDefinition> {
  readonly kind: 'uniqueIds'
  readonly name: string
  readonly type: UniqueIdTraitKind
  readonly columns?: readonly ModelAttributeKey<TTable>[]
  readonly generator?: () => string
}

export type ModelTrait<TTable extends TableDefinition = TableDefinition> = UniqueIdTrait<TTable>

export interface UniqueIdRuntimeConfig<TTable extends TableDefinition = TableDefinition> {
  readonly usesUniqueIds: boolean
  readonly columns: readonly ModelAttributeKey<TTable>[]
  readonly generator: () => string
  readonly traitName: string
  readonly traitType: UniqueIdTraitKind
}

export interface DefineModelOptions<
  TTable extends TableDefinition = TableDefinition,
  TScopes extends ModelScopesDefinition = EmptyScopeMap,
  TRelations extends RelationMap = RelationMap,
> {
  name?: string
  primaryKey?: ModelAttributeKey<TTable>
  connectionName?: string
  morphClass?: string
  with?: readonly string[]
  pendingAttributes?: Partial<InferInsert<TTable>>
  preventLazyLoading?: boolean
  preventAccessingMissingAttributes?: boolean
  automaticEagerLoading?: boolean
  timestamps?: boolean
  createdAtColumn?: ModelAttributeKey<TTable>
  updatedAtColumn?: ModelAttributeKey<TTable>
  fillable?: readonly (ModelAttributeKey<TTable> | '*')[]
  guarded?: readonly (ModelAttributeKey<TTable> | '*')[]
  scopes?: TScopes
  globalScopes?: ModelScopeMap<TTable>
  relations?: TRelations
  casts?: Record<string, ModelCastDefinition>
  accessors?: Record<string, ModelAccessor>
  mutators?: Record<string, ModelMutator>
  hidden?: readonly string[]
  visible?: readonly string[]
  appended?: readonly string[]
  serializeDate?: ModelDateSerializer
  collection?: ModelCollectionFactory<TTable>
  prunable?: ModelPrunableDefinition<TTable>
  massPrunable?: boolean
  touches?: readonly string[]
  traits?: readonly ModelTrait<TTable>[]
  uniqueIds?: readonly ModelAttributeKey<TTable>[]
  newUniqueId?: () => string
  replicationExcludes?: readonly string[]
  softDeletes?: boolean
  deletedAtColumn?: ModelAttributeKey<TTable>
  events?: Partial<Record<ModelLifecycleEventName, ModelLifecycleEventHandler<TTable, TRelations> | readonly ModelLifecycleEventHandler<TTable, TRelations>[]>>
  observers?: readonly unknown[]
}

export interface ModelDefinition<
  TTable extends TableDefinition = TableDefinition,
  TScopes extends ModelScopesDefinition = EmptyScopeMap,
  TRelations extends RelationMap = RelationMap,
> {
  readonly kind: 'model'
  readonly table: TTable
  readonly untyped: boolean
  readonly name: string
  readonly primaryKey: ModelAttributeKey<TTable>
  readonly connectionName?: string
  readonly morphClass: string
  readonly with: readonly string[]
  readonly pendingAttributes: Partial<InferInsert<TTable>>
  readonly preventLazyLoading: boolean
  readonly preventAccessingMissingAttributes: boolean
  readonly automaticEagerLoading: boolean
  readonly timestamps: boolean
  readonly createdAtColumn?: ModelAttributeKey<TTable>
  readonly updatedAtColumn?: ModelAttributeKey<TTable>
  readonly fillable: readonly string[]
  readonly hasExplicitFillable?: boolean
  readonly guarded: readonly string[]
  readonly hasExplicitGuarded?: boolean
  readonly scopes: TScopes
  readonly globalScopes: ModelScopeMap<TTable>
  readonly relations: TRelations
  readonly casts: Record<string, ModelCastDefinition>
  readonly accessors: Record<string, ModelAccessor>
  readonly mutators: Record<string, ModelMutator>
  readonly hidden: readonly string[]
  readonly visible: readonly string[]
  readonly appended: readonly string[]
  readonly serializeDate?: ModelDateSerializer
  readonly collection?: ModelCollectionFactory<TTable>
  readonly prunable?: ModelPrunableDefinition<TTable>
  readonly massPrunable: boolean
  readonly touches: readonly string[]
  readonly traits: readonly ModelTrait<TTable>[]
  readonly uniqueIdConfig: UniqueIdRuntimeConfig<TTable> | null
  readonly replicationExcludes: readonly string[]
  readonly softDeletes: boolean
  readonly deletedAtColumn?: ModelAttributeKey<TTable>
  readonly events: Partial<Record<ModelLifecycleEventName, readonly ModelLifecycleEventHandler[]>>
  readonly observers: readonly unknown[]
}

export interface ModelReference<
  TTable extends TableDefinition = TableDefinition,
  TScopes extends ModelScopesDefinition = EmptyScopeMap,
  TRelations extends RelationMap = RelationMap,
> {
  readonly definition: ModelDefinition<TTable, TScopes, TRelations>
}

export type DynamicRelationResolver = () => RelationDefinition
export type ModelMorphLoadMap = Readonly<Record<string, string | readonly string[] | Readonly<Record<string, RelationConstraintDefinition>>>>
export type ModelAggregateLoad = {
  readonly relation: string
  readonly kind: RelationAggregateKind
  readonly column?: string
  readonly alias?: string
  readonly constraint?: RelationConstraintDefinition
}

export type ModelScopeArgs<TScope>
  = TScope extends (query: unknown, ...args: infer TArgs) => unknown ? TArgs : never

export type ModelScopeMethods<
  TTable extends TableDefinition,
  TScopes extends ModelScopesDefinition,
  TRelations extends RelationMap = RelationMap,
  TLoaded = unknown,
  TJoinedTables extends string = never,
> = {
  [K in keyof TScopes]:
  TScopes[K] extends (query: infer TQuery, ...args: infer TArgs) => ModelQueryBuilder<TTable>
    ? ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes> extends TQuery
      ? (...args: TArgs) => ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
      : never
    : never
}

export interface ModelRepositoryLike<
  TTable extends TableDefinition = TableDefinition,
  TScopes extends ModelScopesDefinition = EmptyScopeMap,
  TRelations extends RelationMap = RelationMap,
> {
  readonly definition: ModelDefinition<TTable, TScopes, TRelations>
  getConnection(): DatabaseContext
}
