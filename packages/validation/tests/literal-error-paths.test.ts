import { expect, expectTypeOf, it } from 'vitest'
import { field, schema, safeParse, validate, ValidationException } from '@holo-js/validation'

it('keeps literal record errors separate through bags and serialized validation failures', async () => {
  const contract = schema({ metadata: field.record(field.record(field.string().required())) })
  const input = { metadata: { 'a.b': { c: 42 }, a: { 'b.c': '' }, '': { ' a ': '' }, '001': { '9007199254740993': 42 } } }
  const result = await safeParse(input, contract)
  const errors = {
    'metadata["a.b"].c': ['This field must be text.'],
    'metadata.a["b.c"]': ['This field is required.'],
    'metadata[""][" a "]': ['This field is required.'],
    'metadata["001"]["9007199254740993"]': ['This field must be text.'],
  }
  expect(result.valid).toBe(false)
  expect(result.errors.flatten()).toEqual(errors)
  expect(result.errors.get('metadata["a.b"].c')).toEqual(['This field must be text.'])
  expect(result.errors.metadata?.['a.b']?.c).toEqual(['This field must be text.'])
  expect(result.errors.metadata?.a?.['b.c']).toEqual(['This field is required.'])
  expect(result.errors.metadata?.['']?.[' a ']).toEqual(['This field is required.'])
  expectTypeOf(result.errors.metadata?.['a.b']?.c).toEqualTypeOf<readonly string[] | undefined>()
  try {
    await validate(input, contract)
    expect.unreachable('Expected invalid record members')
  } catch (error) {
    if (!(error instanceof ValidationException)) throw error
    expect(error.toJSON().errors).toEqual(errors)
  }
})

it('preserves ordinary dotted paths and array indexes', async () => {
  const result = await safeParse({ title: '', tags: [''] }, schema({ title: field.string().required(), tags: field.array(field.string().required()) }))
  expect(result.errors.flatten()).toEqual({ title: ['This field is required.'], 'tags.0': ['This field is required.'] })
  expect(result.errors.get('tags[0]')).toEqual(['This field is required.'])
})
