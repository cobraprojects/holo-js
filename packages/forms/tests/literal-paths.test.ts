import { expect, it } from 'vitest'
import { field, schema } from '@holo-js/validation'
import { collectFormDirtyPaths, createFormClient } from '../src/internal/client'

it('edits literal member paths and validates their record container on change', async () => {
  const client = createFormClient(schema({ metadata: field.record(field.string().required()) }), {
    validateOn: 'change',
    initialValues: { metadata: { 'a.b': 'blue', '': 'empty', ' a ': 'spaces', '01': 'zero-one', '9007199254740993': 'large' } },
  })
  await client.setValue('metadata["a.b"]', '')
  expect(client.values.metadata).toEqual({ 'a.b': '', '': 'empty', ' a ': 'spaces', '01': 'zero-one', '9007199254740993': 'large' })
  expect(client.errors.first('metadata["a.b"]')).toBe('This field is required.')
  expect(client.fields.metadata.errors).toEqual(['This field is required.'])
  expect(collectFormDirtyPaths(client.values, { metadata: { 'a.b': 'blue', '': 'empty', ' a ': 'spaces', '01': 'zero-one', '9007199254740993': 'large' } })).toEqual(['metadata["a.b"]'])
  await client.setValue('metadata["01"]', 'changed')
  await client.setValue('metadata["9007199254740993"]', 'changed')
  expect(client.values.metadata['01']).toBe('changed')
  expect(client.values.metadata['9007199254740993']).toBe('changed')
  expect(client.values.metadata['1']).toBeUndefined()
  await client.setValue('metadata[""]', '')
  expect(client.values.metadata['']).toBe('')
  expect(client.errors.first('metadata[""]')).toBe('This field is required.')
  await client.setValue('metadata["a.b"]', 'green')
  expect(client.errors.has('metadata["a.b"]')).toBe(false)
  expect(client.errors.first('metadata[""]')).toBe('This field is required.')
})

it('reads, edits and blurs literal schema fields without affecting siblings', async () => {
  const client = createFormClient(schema({
    'a.b': field.string().required(),
    a: { b: field.string().required() },
  }), {
    validateOn: 'blur',
    initialValues: { 'a.b': 'literal', a: { b: 'nested' } },
  })
  expect(client.fields['a.b'].value).toBe('literal')
  await client.fields['a.b'].set('')
  await client.fields.a.b.set('')
  await client.validate()
  expect(client.errors.flatten()).toEqual({ '["a.b"]': ['This field is required.'], 'a.b': ['This field is required.'] })
  await client.fields['a.b'].set('restored')
  await client.fields['a.b'].onBlur()
  expect(client.errors.has('["a.b"]')).toBe(false)
  expect(client.errors.has('a.b')).toBe(true)
  expect(client.fields['a.b'].dirty).toBe(true)
  expect(client.fields['a.b'].touched).toBe(true)
})
