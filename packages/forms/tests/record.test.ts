import { expect, expectTypeOf, it } from 'vitest'
import { field, schema, validate } from '@holo-js/validation'
import { createFormClient } from '../src/internal/client'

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
