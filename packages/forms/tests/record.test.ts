import { expect, expectTypeOf, it } from 'vitest'
import { field, schema, safeParse, validate } from '@holo-js/validation'
import { createFormClient } from '../src/internal/client'

it('preserves literal record keys and empty records through form submission', async () => {
  const contract = schema({ metadata: field.record(field.string()) })
  const records: Record<string, string>[] = [{ '0': 'zero', 'a.b': 'blue', '': 'empty', ' a ': 'spaces', 'a[b]': 'brackets', 'a"b': 'quote', 'a\\b': 'slash' }, {}]
  for (const metadata of records) {
    const client = createFormClient(contract, {
      initialValues: { metadata },
      submitter: async ({ formData }) => ({ ok: true, status: 200, data: await validate(formData, contract) }),
    })
    await expect(client.submit()).resolves.toMatchObject({ ok: true, data: { metadata } })
  }
})

it('keeps dynamic record state through editing, member errors and form submission', async () => {
  const contract = schema({ metadata: field.record(field.string().required()) })
  const client = createFormClient(contract, {
    initialValues: { metadata: { color: 'blue' } },
    submitter: async ({ values, formData }) => {
      expectTypeOf(values.metadata).toEqualTypeOf<Record<string, string>>()
      expect(values).toEqual({ metadata: { size: 'large', color: 'green' } })
      return { ok: true, status: 200, data: await validate(formData, contract) }
    },
  })
  expectTypeOf(client.values.metadata).toEqualTypeOf<Record<string, string>>()
  await client.setValue('metadata', { size: 'large', color: '' })
  await expect(client.submit()).resolves.toMatchObject({ valid: false })
  expect(client.errors.first('metadata.color')).toBe('This field is required.')
  await client.setValue('metadata', { size: 'large', color: 'green' })
  await expect(client.submit()).resolves.toMatchObject({ ok: true, data: { metadata: { size: 'large', color: 'green' } } })
})

it('owns record values assigned through native form setters', async () => {
  const client = createFormClient(schema({ metadata: field.record(field.array(field.string())) }), {
    initialValues: { metadata: {} },
  })
  const metadata = { colors: ['blue'] }
  await client.setValue('metadata', metadata)
  metadata.colors.push('red')
  expect(client.values.metadata).toEqual({ colors: ['blue'] })
  client.values.metadata.colors?.push('green')
  expect(metadata).toEqual({ colors: ['blue', 'red'] })
})

it('preserves empty arrays nested in records and arrays through form submission', async () => {
  const contract = schema({
    metadata: field.record(field.array(field.string())),
    groups: field.array(field.record(field.array(field.string()))),
    rows: field.array(field.array(field.string())),
  })
  const values: NonNullable<typeof contract.$data> = {
    metadata: { empty: [], full: ['x'], 'a.b': [], '': [], '[[]]': [], '[{}]': [] },
    groups: [{ empty: [] }, {}],
    rows: [[], ['x']],
  }
  const client = createFormClient(contract, {
    initialValues: values,
    submitter: async ({ formData }) => ({ ok: true, status: 200, data: await validate(formData, contract) }),
  })
  await expect(client.submit()).resolves.toMatchObject({ ok: true, data: values })
})

it.each([
  { item: field.array(field.string()).required(), message: 'This field is required.' },
  { item: field.array(field.string()).min(1), message: 'This field must contain at least 1 item.' },
])('applies $message to empty arrays decoded from native form data', async ({ item, message }) => {
  const form = new FormData()
  form.set('metadata[empty][[]]', '')
  const result = await safeParse(form, schema({ metadata: field.record(item) }))
  expect(result.valid).toBe(false)
  expect(result.errors.first('metadata.empty')).toBe(message)
})

it('rejects unsafe empty-array markers and nonempty marker payloads', async () => {
  const contract = schema({ metadata: field.record(field.array(field.string())) })
  for (const [name, value] of [
    ['metadata[empty][[]]', 'unexpected'],
    ['metadata[__proto__][[]]', ''],
    ['metadata[constructor][[]]', ''],
    ['metadata[prototype][[]]', ''],
  ] as const) {
    const form = new FormData()
    form.set(name, value)
    const result = await safeParse(form, contract)
    expect(result.valid).toBe(false)
    expect(result.errors.has('_root')).toBe(true)
  }
})
