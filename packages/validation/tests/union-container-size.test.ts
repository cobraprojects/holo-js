import { describe, expect, expectTypeOf, it } from 'vitest'
import { field, schema, safeParse, validate, type InferValidationSchemaData, type WebFileLike } from '@holo-js/validation'

const upload = { name: 'large.bin', size: 100, type: 'application/octet-stream' }
const record = field.record(field.union([field.string(), field.number()]))

describe('union container sizes', () => {
  it.each([
    { rule: 'min', limit: 100, valid: true },
    { rule: 'min', limit: 101, valid: false },
    { rule: 'max', limit: 100, valid: true },
    { rule: 'max', limit: 99, valid: false },
    { rule: 'size', limit: 100, valid: true },
    { rule: 'size', limit: 3, valid: false },
  ] as const)('measures file-like bytes for $rule($limit)', async ({ rule, limit, valid }) => {
    const contract = schema({ value: field.union([field.file(), field.string()])[rule](limit) })
    expectTypeOf<InferValidationSchemaData<typeof contract>>().toEqualTypeOf<{ value: WebFileLike | string }>()
    expect((await safeParse({ value: upload }, contract)).valid).toBe(valid)
  })

  it.each([
    { rule: 'min', limit: 4, fileValid: true, recordValid: false },
    { rule: 'max', limit: 3, fileValid: false, recordValid: true },
    { rule: 'size', limit: 3, fileValid: false, recordValid: true },
    { rule: 'size', limit: 100, fileValid: true, recordValid: false },
  ] as const)('uses the selected ambiguous branch for $rule($limit)', async ({ rule, limit, fileValid, recordValid }) => {
    const fileFirst = schema({ value: field.union([field.file(), record])[rule](limit) })
    const recordFirst = schema({ value: field.union([record, field.file()])[rule](limit) })
    expect((await safeParse({ value: upload }, fileFirst)).valid).toBe(fileValid)
    expect((await safeParse({ value: upload }, recordFirst)).valid).toBe(recordValid)
    expectTypeOf<InferValidationSchemaData<typeof recordFirst>>().toEqualTypeOf<{ value: Record<string, string | number> | WebFileLike }>()
  })

  it('uses the successful branch after custom-rule rejection and through nested unions', async () => {
    const fileRejected = schema({ value: field.union([field.file().customAsync(async () => false), record]).size(3) })
    const recordRejected = schema({ value: field.union([record.custom(() => false), field.file()]).size(100) })
    const nestedRecord = schema({ value: field.union([field.union([record, field.file()]), field.string()]).size(3) })
    const nestedFile = schema({ value: field.union([field.union([field.file(), record]), field.string()]).size(100) })
    for (const contract of [fileRejected, recordRejected, nestedRecord, nestedFile]) {
      await expect(validate({ value: upload }, contract)).resolves.toEqual({ value: upload })
    }
  })

  it('isolates selected branch sizing across concurrent members and parses', async () => {
    const contract = schema({ values: field.array(field.union([field.file(), record]).max(10)) })
    const results = await Promise.all([
      safeParse({ values: [upload, { a: 1 }] }, contract),
      safeParse({ values: [{ a: 1 }, upload] }, contract),
    ])
    expect(results.map(result => result.valid)).toEqual([false, false])
    expect(results[0]?.errors.flatten()).toEqual({ 'values.0': ['This field must be 10 or less.'] })
    expect(results[1]?.errors.flatten()).toEqual({ 'values.1': ['This field must be 10 or less.'] })
  })

  it('measures transformed outputs while retaining ambiguous record context', async () => {
    const fileText = schema({ value: field.union([field.file().transform(() => 'hello'), field.number()]).size(5) })
    await expect(validate({ value: upload }, fileText)).resolves.toEqual({ value: 'hello' })
    const recordNumber = schema({ value: field.union([record.transform(() => 7), field.string()]).size(7) })
    await expect(validate({ value: upload }, recordNumber)).resolves.toEqual({ value: 7 })
    const unionText = schema({ value: field.union([field.file(), record]).transform(() => 'hello').size(5) })
    await expect(validate({ value: upload }, unionText)).resolves.toEqual({ value: 'hello' })
    const transformedUpload = schema({ value: field.union([field.string().transform(() => upload), field.number()]).size(100) })
    await expect(validate({ value: 'upload' }, transformedUpload)).resolves.toEqual({ value: upload })
    const transformedFile = schema({ value: field.union([record.transform(() => new File(['x'], 'small.txt')), field.string()]).size(1) })
    const result = await validate({ value: upload }, transformedFile)
    expect(result.value).toBeInstanceOf(File)
    if (!(result.value instanceof File)) throw new Error('Expected transformed file')
    expect(result.value.size).toBe(1)
  })
})
