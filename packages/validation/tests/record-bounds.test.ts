import { describe, expect, expectTypeOf, it } from 'vitest'
import { field, schema, safeParse, validate, type InferValidationSchemaData } from '@holo-js/validation'

describe('record entry bounds', () => {
  it.each(['max', 'size'] as const)('rejects oversized records before running members for %s', async (rule) => {
    const visited: string[] = []
    const contract = schema({ metadata: field.record(field.string().customAsync(async (value) => {
      visited.push(value)
      return true
    }))[rule](1, 'Too many entries.') })
    const result = await safeParse({ metadata: { color: 'blue', size: 'large' } }, contract)
    expect(result.valid).toBe(false)
    expect(result.errors.flatten()).toEqual({ metadata: ['Too many entries.'] })
    expect(visited).toEqual([])
    await expect(validate({ metadata: { color: 'blue' } }, contract)).resolves.toEqual({ metadata: { color: 'blue' } })
    expect(visited).toEqual(['blue'])
  })

  it('respects transforms before collection limits', async () => {
    const contract = schema({ metadata: field.record(field.string())
      .transform(values => Object.fromEntries(Object.entries(values).slice(0, 1)))
      .size(1) })
    await expect(validate({ metadata: { color: 'blue', size: 'large' } }, contract)).resolves.toEqual({ metadata: { color: 'blue' } })
  })

  it.each([
    { rule: 'min', limit: 0, expected: [true, true, true] },
    { rule: 'min', limit: 1, expected: [false, true, true] },
    { rule: 'max', limit: 0, expected: [true, false, false] },
    { rule: 'max', limit: 1, expected: [true, true, false] },
    { rule: 'size', limit: 0, expected: [true, false, false] },
    { rule: 'size', limit: 1, expected: [false, true, false] },
  ] as const)('$rule($limit) counts own entries with inclusive bounds', async ({ rule, limit, expected }) => {
    const contract = schema({ metadata: field.record(field.string())[rule](limit) })
    expectTypeOf<InferValidationSchemaData<typeof contract>>().toEqualTypeOf<{ metadata: Record<string, string> }>()
    for (const [index, metadata] of [{}, { color: 'blue' }, { color: 'blue', size: 'large' }].entries()) {
      const result = await safeParse({ metadata }, contract)
      expect(result.valid).toBe(expected[index])
      const standard = await contract['~standard'].validate({ metadata })
      if (expected[index]) {
        expect(result.data).toEqual({ metadata })
        expect(standard).toEqual({ value: { metadata } })
      } else {
        expect(result.errors.has('metadata')).toBe(true)
        expect(standard).toHaveProperty('issues')
      }
    }
  })

  it.each([
    { rule: 'min', limit: 2, metadata: { color: 'blue' }, message: 'Add another entry.' },
    { rule: 'max', limit: 0, metadata: { color: 'blue' }, message: 'Remove this entry.' },
    { rule: 'size', limit: 2, metadata: { color: 'blue' }, message: 'Exactly two entries.' },
  ] as const)('preserves custom $rule messages at the record path', async ({ rule, limit, metadata, message }) => {
    const contract = schema({ metadata: field.record(field.string())[rule](limit, message) })
    const result = await safeParse({ metadata }, contract)
    expect(result.errors.flatten()).toEqual({ metadata: [message] })
  })

  it('reports entry counts rather than numeric comparisons', async () => {
    const contract = schema({
      minimum: field.record(field.string()).min(1),
      maximum: field.record(field.string()).max(1),
      exact: field.record(field.string()).size(2),
    })
    const result = await safeParse({ minimum: {}, maximum: { a: 'a', b: 'b' }, exact: {} }, contract)
    expect(result.errors.flatten()).toEqual({
      minimum: ['This field must contain at least 1 item.'],
      maximum: ['This field must contain 1 item or fewer.'],
      exact: ['This field must contain exactly 2 items.'],
    })
  })

  it('retains member validation when the entry count passes', async () => {
    const contract = schema({ metadata: field.record(field.string().required()).min(1).max(2).size(2) })
    const result = await safeParse({ metadata: { color: '', size: 42 } }, contract)
    expect(result.valid).toBe(false)
    expect(result.errors.flatten()).toEqual({
      'metadata.color': ['This field is required.'],
      'metadata.size': ['This field must be text.'],
    })
  })

  it('composes bounds with optional, nullable and default records', async () => {
    const contract = schema({
      optional: field.record(field.string()).min(1).optional(),
      nullable: field.record(field.string()).max(1).nullable(),
      defaults: field.record(field.string()).size(0).default({}),
    })
    expectTypeOf<InferValidationSchemaData<typeof contract>>().toEqualTypeOf<{
      optional: Record<string, string> | undefined
      nullable: Record<string, string> | null
      defaults: Record<string, string>
    }>()
    await expect(validate({ nullable: null }, contract)).resolves.toEqual({ nullable: null, defaults: {} })
    expect((await safeParse({ optional: {}, nullable: null }, contract)).valid).toBe(false)
    await expect(validate({ optional: { color: 'blue' }, nullable: {} }, contract)).resolves.toEqual({ optional: { color: 'blue' }, nullable: {}, defaults: {} })
  })

  it('counts records inside unions and applies union constraints to selected record outputs', async () => {
    const contract = schema({ metadata: field.union([
      field.record(field.number()).min(1).max(2),
      field.array(field.number()),
    ]).size(1) })
    expectTypeOf<InferValidationSchemaData<typeof contract>>().toEqualTypeOf<{ metadata: Record<string, number> | number[] }>()
    for (const metadata of [{ count: 42 }, { size: 100 }, [42], Object.assign(Object.create(null), { count: 42 })]) {
      await expect(validate({ metadata }, contract)).resolves.toEqual({ metadata })
    }
    for (const metadata of [{}, { a: 1, b: 2 }, { a: 1, b: 2, c: 3 }, [], ['42']]) {
      expect((await safeParse({ metadata }, contract)).valid).toBe(false)
    }
    const selected = schema({ metadata: field.union([
      field.record(field.string()).max(0).transform(() => 'empty'),
      field.record(field.string()).min(1).transform(() => 'populated'),
    ]) })
    await expect(validate({ metadata: {} }, selected)).resolves.toEqual({ metadata: 'empty' })
    await expect(validate({ metadata: { color: 'blue' } }, selected)).resolves.toEqual({ metadata: 'populated' })
  })
})
