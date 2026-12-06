import { expect, expectTypeOf, it } from 'vitest'
import { field, schema, validate } from '@holo-js/validation'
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
