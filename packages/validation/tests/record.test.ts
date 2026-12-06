import { describe, expect, expectTypeOf, it } from 'vitest'
import { field, schema, safeParse, validate, ValidationException, type InferValidationSchemaData } from '@holo-js/validation'

describe('record validation', () => {
  it('keeps literal member segments in standard validation issue paths', async () => {
    const record = field.record(field.record(field.string().required()))
    await expect(record['~standard'].validate({
      'a.b': { '': 42 },
      a: { 'b.': '' },
    })).resolves.toEqual({
      issues: [
        { path: [{ key: 'a.b' }, { key: '' }], message: 'This field must be text.' },
        { path: [{ key: 'a' }, { key: 'b.' }], message: 'This field is required.' },
      ],
    })
  })

  it('returns issues for invalid members with prototype-named keys', async () => {
    const record = field.record(field.string())
    for (const key of ['toString', 'hasOwnProperty', 'valueOf']) {
      await expect(record['~standard'].validate({ [key]: 42 })).resolves.toEqual({
        issues: [{ path: [{ key }], message: 'This field must be text.' }],
      })
    }
  })

  it('preserves dynamic keys, empty objects and precise inferred output', async () => {
    const contract = schema({ metadata: field.record(field.string()) })
    expectTypeOf<InferValidationSchemaData<typeof contract>>().toEqualTypeOf<{ metadata: Record<string, string> }>()
    expectTypeOf<NonNullable<typeof contract.$data>>().toEqualTypeOf<{ metadata: Record<string, string> }>()
    expectTypeOf<NonNullable<(typeof contract)['~standard']['types']>['output']>().toEqualTypeOf<{ metadata: Record<string, string> }>()
    for (const metadata of [{ color: 'blue', size: 'large' }, {}, { 'display name': 'Blue', '0': 'zero', 'a.b': 'literal' }, Object.assign(Object.create(null), { color: 'blue' })]) {
      const input = { metadata }
      await expect(validate(input, contract)).resolves.toEqual(input)
      await expect(contract['~standard'].validate(input)).resolves.toEqual({ value: input })
      await expect(field.record(field.string())['~standard'].validate(metadata)).resolves.toEqual({ value: metadata })
    }
  })

  it('reports invalid members and required values at their paths', async () => {
    const result = await safeParse({ metadata: { color: 42, size: '' } }, schema({ metadata: field.record(field.string().required()) }))
    expect(result.valid).toBe(false)
    expect(result.errors.flatten()).toEqual({
      'metadata.color': ['This field must be text.'],
      'metadata.size': ['This field is required.'],
    })
  })

  it('composes record and member unions without changing object or list shapes', async () => {
    const contract = schema({ metadata: field.union([field.record(field.union([field.string(), field.number()])), field.array(field.string())]) })
    expectTypeOf<InferValidationSchemaData<typeof contract>>().toEqualTypeOf<{ metadata: Record<string, string | number> | string[] }>()
    for (const metadata of [{ color: 'blue', count: 3 }, ['blue'], {}]) {
      await expect(validate({ metadata }, contract)).resolves.toEqual({ metadata })
    }
    for (const metadata of [{ color: true }, [3], 'blue', null]) {
      expect((await safeParse({ metadata }, contract)).valid).toBe(false)
    }
  })

  it('supports optional, nullable, defaults and nested records with member transforms', async () => {
    const contract = schema({
      optional: field.record(field.string().field).optional(),
      nullable: field.record(field.string()).nullable(),
      defaults: field.record(field.string()).default({ color: 'blue' }),
      nested: field.record(field.record(field.string().transform(value => value.length))),
    })
    expectTypeOf<InferValidationSchemaData<typeof contract>>().toEqualTypeOf<{
      optional: Record<string, string> | undefined
      nullable: Record<string, string> | null
      defaults: Record<string, string>
      nested: Record<string, Record<string, number>>
    }>()
    await expect(validate({ nullable: null, nested: { settings: { color: 'blue' } } }, contract)).resolves.toEqual({
      nullable: null, defaults: { color: 'blue' }, nested: { settings: { color: 4 } },
    })
  })

  it('applies asynchronous member rules and selects a passing record union branch', async () => {
    const member = field.string().customAsync(async value => value === 'blue' || 'Choose blue.')
    const failed = await safeParse({ metadata: { color: 'red' } }, schema({ metadata: field.record(member) }))
    expect(failed.errors.first('metadata.color')).toBe('Choose blue.')
    const contract = schema({ metadata: field.union([
      field.record(member).transform(() => 'blue'),
      field.record(field.string()).transform(() => 'other'),
    ]) })
    await expect(validate({ metadata: { color: 'red' } }, contract)).resolves.toEqual({ metadata: 'other' })
    await expect(validate({ metadata: { color: 'blue' } }, contract)).resolves.toEqual({ metadata: 'blue' })
  })

  it('normalizes real form and JSON request members using existing scalar rules', async () => {
    const contract = schema({ metadata: field.record(field.number()) })
    const form = new FormData()
    form.set('metadata[count]', '3')
    await expect(validate(form, contract)).resolves.toEqual({ metadata: { count: 3 } })
    const request = new Request('http://localhost/settings', { method: 'POST', body: JSON.stringify({ metadata: { count: 3 } }), headers: { 'content-type': 'application/json' } })
    await expect(validate(request, contract)).resolves.toEqual({ metadata: { count: 3 } })
    const strict = schema({ metadata: field.union([field.record(field.number()), field.string()]) })
    expect((await safeParse({ metadata: { count: '3' } }, strict)).valid).toBe(false)
  })

  it('rejects non-record values, inherited prototypes and unsafe keys', async () => {
    const contract = schema({ metadata: field.record(field.string()) })
    const invalid = [[], ['blue'], 'blue', 1, true, null, new Date(), new Map(), Object.create({ color: 'blue' }),
      ...['__proto__', 'constructor', 'prototype', 'a.__proto__.b'].map(key => JSON.parse(JSON.stringify({ [key]: 'unsafe' }))),
    ]
    for (const metadata of invalid) {
      const result = await safeParse({ metadata }, contract)
      expect(result.valid).toBe(false)
      expect(result.errors.has('metadata')).toBe(true)
      await expect(field.record(field.string())['~standard'].validate(metadata)).resolves.toHaveProperty('issues')
    }
    expect(Object.hasOwn(Object.prototype, 'color')).toBe(false)
  })

  it('redacts sensitive record members from validation exceptions', async () => {
    const contract = schema({ credentials: field.record(field.password()), metadata: field.record(field.string()), title: field.string().required() })
    try {
      await validate({ credentials: { admin: 'secret' }, metadata: { password: 'secret', color: 'blue' }, title: '' }, contract)
      expect.unreachable('Expected validation failure')
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationException)
      if (!(error instanceof ValidationException)) throw error
      expect(error.toJSON().values).toEqual({ metadata: { color: 'blue' }, title: '' })
    }
  })
})
