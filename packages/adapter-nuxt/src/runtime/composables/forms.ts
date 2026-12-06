import { appendFieldPath, createObjectContainer, normalizeFieldPath } from '@holo-js/validation/internal/error-bag'
import { onScopeDispose, reactive, shallowRef, watchEffect } from 'vue'
import { useCookie } from '#app'
import { normalizeHoloHttpError } from '@holo-js/adapter-shared/client'
import type { InferFormData } from '@holo-js/forms'
import { DEFAULT_VALIDATION_BAG, createErrorBag, type ValidationErrorBag, type ValidationSchema } from '@holo-js/validation'
import {
  type InferFormFieldTree,
  type UseFormOptions,
  type UseFormResult,
  createFormClient,
  getFormValueAtPath as getValueAtPath,
} from '@holo-js/forms/internal/client'
import { renderNuxtClientHttpErrorPage } from './client-errors'
import { isPlainObject } from './object'

export {
  type ClientCsrfOptions,
  type ClientSubmitContext,
  type ClientSubmitResult,
  type FormFieldState,
  type FormFieldTree,
  type FormRequestCredentials,
  type UseFormOptions,
  type UseFormResult,
  type ValidateOnMode,
} from '@holo-js/forms/internal/client'

type FormValuesBridge = {
  readonly values: unknown
  setValue(path: string, value: unknown): Promise<void>
}

type FormValuesGetter = () => FormValuesBridge
type FlashedValidationPayload = {
  readonly bag?: string
  readonly errors?: Record<string, readonly string[]>
}
type ParsedFlashedValidationPayload = {
  readonly bag: string
  readonly errors: Record<string, readonly string[]>
}
type NuxtCookieValue = string | FlashedValidationPayload | null
type FormHttpFailure = {
  readonly ok: false
  readonly status: number
  readonly errors?: Record<string, readonly string[]>
}

const FORM_FAILURE_COOKIE = 'holo_form_failure'

const ARRAY_MUTATION_METHODS = new Set([
  'copyWithin',
  'fill',
  'pop',
  'push',
  'reverse',
  'shift',
  'sort',
  'splice',
  'unshift',
])

function readBrowserCookie(name: string): string | undefined {
  const cookie = (globalThis as { readonly document?: { readonly cookie?: string } }).document?.cookie
  if (!cookie) {
    return undefined
  }

  for (const segment of cookie.split(';')) {
    const trimmed = segment.trim()
    const separator = trimmed.indexOf('=')
    if (separator <= 0) {
      continue
    }

    if (trimmed.slice(0, separator) === name) {
      return trimmed.slice(separator + 1)
    }
  }

  return undefined
}

function readCookie(name: string): NuxtCookieValue | undefined {
  try {
    const cookie = useCookie<NuxtCookieValue>(name)
    if (typeof cookie.value === 'string' || isPlainObject(cookie.value)) {
      return cookie.value
    }
  } catch {
    return readBrowserCookie(name)
  }

  return readBrowserCookie(name)
}

function parseFlashedValidationPayload(): ParsedFlashedValidationPayload | undefined {
  const value = readCookie(FORM_FAILURE_COOKIE)
  if (!value) {
    return undefined
  }

  try {
    const decoded = typeof value === 'string'
      ? JSON.parse(decodeURIComponent(value)) as unknown
      : value
    if (!isPlainObject(decoded) || !isPlainObject(decoded.errors)) {
      return undefined
    }

    return {
      bag: typeof decoded.bag === 'string' ? decoded.bag : DEFAULT_VALIDATION_BAG,
      errors: decoded.errors as Record<string, readonly string[]>,
    }
  } catch {
    return undefined
  }
}

function getHttpFailureMessage(result: FormHttpFailure): string | undefined {
  return result.errors?._root?.[0]
}

function renderFormHttpFailure(result: unknown): void {
  if (!isPlainObject(result)) {
    return
  }

  const httpError = result.ok === false && typeof result.status === 'number'
    ? normalizeHoloHttpError({
        status: result.status,
        message: getHttpFailureMessage(result as FormHttpFailure),
      })
    : normalizeHoloHttpError(result)

  if (!httpError || httpError.status === 422) {
    return
  }

  renderNuxtClientHttpErrorPage(httpError)
}

function createHttpHandledFormOptions<TData, TSuccess>(
  options: UseFormOptions<TData, TSuccess>,
): UseFormOptions<TData, TSuccess> {
  const submitter = options.submitter
  if (!submitter) {
    return options
  }

  return {
    ...options,
    async submitter(context) {
      try {
        const result = await submitter(context)
        renderFormHttpFailure(result)
        return result
      } catch (error) {
        renderFormHttpFailure(error)
        throw error
      }
    },
  }
}

export function useValidationErrors<TData = Record<string, unknown>>(
  bag = DEFAULT_VALIDATION_BAG,
): ValidationErrorBag<TData> {
  const payload = parseFlashedValidationPayload()
  if (!payload || payload.bag !== bag) {
    return createErrorBag<TData>()
  }

  return createErrorBag<TData>(payload.errors)
}

function createArrayMutationView(
  source: readonly unknown[],
  path: string,
  getForm: FormValuesGetter,
  version: { value: number },
  cache: WeakMap<readonly unknown[], unknown[]>,
): unknown[] {
  const cached = cache.get(source)
  if (cached) {
    return cached
  }

  const proxy = new Proxy([] as unknown[], {
    get(_target, key) {
      void version.value
      const current = getValueAtPath(getForm().values, path)
      if (!Array.isArray(current)) {
        return undefined
      }

      const value = Reflect.get(current, key, current)
      if (typeof value !== 'function') {
        return value
      }

      if (typeof key === 'string' && ARRAY_MUTATION_METHODS.has(key)) {
        return (...args: unknown[]) => {
          const latest = getValueAtPath(getForm().values, path)
          if (!Array.isArray(latest)) {
            return undefined
          }

          const next = latest.slice()
          const result = Reflect.get(next, key, next).apply(next, args)
          void getForm().setValue(path, next)
          return result === next ? reactive(proxy) : result
        }
      }

      return value.bind(current)
    },
    set(_target, key, value) {
      const current = getValueAtPath(getForm().values, path)
      if (!Array.isArray(current)) {
        return false
      }

      const next = current.slice()
      Reflect.set(next, key, value)
      void getForm().setValue(path, next)
      return true
    },
    deleteProperty(_target, key) {
      const current = getValueAtPath(getForm().values, path)
      if (!Array.isArray(current)) {
        return false
      }

      const next = current.slice()
      Reflect.deleteProperty(next, key)
      void getForm().setValue(path, next)
      return true
    },
  })

  cache.set(source, proxy)
  return proxy
}

function createObjectMutationView(
  path: string,
  getForm: FormValuesGetter,
  version: { value: number },
  arrayCache: WeakMap<readonly unknown[], unknown[]>,
): Record<string, unknown> {
  const children = new Map<string, Record<string, unknown>>()
  const proxy: Record<string, unknown> = new Proxy(createObjectContainer(), {
    get(_target, key) {
      void version.value
      if (typeof key !== 'string') return undefined
      const memberPath = appendFieldPath(path, key)
      const value = getValueAtPath(getForm().values, memberPath)
      if (isPlainObject(value)) {
        let child = children.get(key)
        if (!child) {
          child = createObjectMutationView(memberPath, getForm, version, arrayCache)
          children.set(key, child)
        }
        return child
      }
      children.delete(key)
      return Array.isArray(value)
        ? createArrayMutationView(value, memberPath, getForm, version, arrayCache)
        : value
    },
    set(_target, key, value) {
      if (typeof key !== 'string' || !isPlainObject(getValueAtPath(getForm().values, path))) return false
      const memberPath = appendFieldPath(path, key)
      try {
        normalizeFieldPath(memberPath)
      } catch {
        return false
      }
      void getForm().setValue(memberPath, value)
      return true
    },
    deleteProperty(_target, key) {
      const current = getValueAtPath(getForm().values, path)
      if (!isPlainObject(current)) return false
      if (!Object.hasOwn(current, key)) return true
      const next = Object.fromEntries(Object.entries(current).filter(([name]) => name !== key))
      if (typeof key === 'string') children.delete(key)
      void getForm().setValue(path, next)
      return true
    },
    has(_target, key) {
      void version.value
      const current = getValueAtPath(getForm().values, path)
      return isPlainObject(current) && Object.hasOwn(current, key)
    },
    ownKeys() {
      void version.value
      const current = getValueAtPath(getForm().values, path)
      for (const key of children.keys()) {
        if (!isPlainObject(current) || !Object.hasOwn(current, key)) children.delete(key)
      }
      return isPlainObject(current) ? Reflect.ownKeys(current) : []
    },
    getOwnPropertyDescriptor(_target, key) {
      void version.value
      const current = getValueAtPath(getForm().values, path)
      return isPlainObject(current) && Object.hasOwn(current, key)
        ? { configurable: true, enumerable: true, writable: true, value: Reflect.get(proxy, key) }
        : undefined
    },
  })
  return proxy
}

function defineValueAccessor(
  target: Record<string, unknown>,
  key: string,
  path: string,
  getForm: FormValuesGetter,
  version: { value: number },
  arrayCache: WeakMap<readonly unknown[], unknown[]>,
): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, key)
  if (descriptor?.get && descriptor?.set) {
    return
  }

  let objectView: Record<string, unknown> | undefined
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      void version.value
      const value = getValueAtPath(getForm().values, path)
      if (isPlainObject(value)) {
        objectView ??= createObjectMutationView(path, getForm, version, arrayCache)
        return objectView
      }
      return Array.isArray(value)
        ? createArrayMutationView(value, path, getForm, version, arrayCache)
        : value
    },
    set(nextValue: unknown) {
      void getForm().setValue(path, nextValue)
    },
  })
}

function syncValuesView(
  target: Record<string, unknown>,
  source: unknown,
  getForm: FormValuesGetter,
  version: { value: number },
  arrayCache: WeakMap<readonly unknown[], unknown[]>,
  prefix = '',
): void {
  if (!isPlainObject(source)) {
    for (const key of Object.keys(target)) {
      delete target[key]
    }

    return
  }

  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(source, key)) {
      delete target[key]
    }
  }

  for (const key of Object.keys(source)) {
    defineValueAccessor(target, key, appendFieldPath(prefix, key), getForm, version, arrayCache)
  }
}

export function useForm<TSchema extends ValidationSchema, TSuccess = unknown>(
  schemaDefinition: TSchema,
  options: UseFormOptions<InferFormData<TSchema>, TSuccess> = {},
): UseFormResult<InferFormData<TSchema>, TSuccess, InferFormFieldTree<TSchema>> {
  const form = shallowRef<UseFormResult<InferFormData<TSchema>, TSuccess, InferFormFieldTree<TSchema>> | undefined>(undefined)
  const version = shallowRef(0)
  let versionCounter = 0
  const rawValues = createObjectContainer()
  const values = reactive(rawValues) as InferFormData<TSchema>
  const arrayCache = new WeakMap<readonly unknown[], unknown[]>()
  let activeForm: FormValuesBridge

  const getActiveForm = () => activeForm

  const currentForm = () => {
    const current = form.value
    if (!current) {
      throw new TypeError('Expected form to be initialized.')
    }

    return current
  }

  const syncValuesFromForm = (localForm: UseFormResult<InferFormData<TSchema>, TSuccess, InferFormFieldTree<TSchema>>) => {
    activeForm = localForm
    syncValuesView(
      rawValues,
      localForm.values,
      getActiveForm,
      version,
      arrayCache,
    )
  }

  const stopWatching = watchEffect((onCleanup) => {
    const localForm = createFormClient(schemaDefinition, createHttpHandledFormOptions(options))
    syncValuesFromForm(localForm)
    form.value = localForm
    version.value = ++versionCounter

    const unsubscribe = localForm.subscribe(() => {
      syncValuesFromForm(localForm)
      version.value = ++versionCounter
    })

    onCleanup(unsubscribe)
  })

  onScopeDispose(stopWatching)

  return reactive({
    get fields() {
      void version.value
      return currentForm().fields
    },
    get values() {
      void version.value
      return values
    },
    get errors() {
      void version.value
      return currentForm().errors
    },
    get submitting() {
      void version.value
      return currentForm().submitting
    },
    get valid() {
      void version.value
      return currentForm().valid
    },
    get lastSubmission() {
      void version.value
      return currentForm().lastSubmission
    },
    subscribe(listener: () => void) {
      return currentForm().subscribe(listener)
    },
    async validate() {
      return await currentForm().validate()
    },
    async validateField(path: string) {
      return await currentForm().validateField(path)
    },
    async submit() {
      const result = await currentForm().submit()
      renderFormHttpFailure(result)
      return result
    },
    reset(nextValues?: Partial<InferFormData<TSchema>>) {
      currentForm().reset(nextValues)
    },
    async setValue(path: string, value: unknown) {
      await currentForm().setValue(path, value)
    },
    applyServerState(result: ReturnType<UseFormResult<InferFormData<TSchema>, TSuccess>['applyServerState']>) {
      return currentForm().applyServerState(result)
    },
  }) as UseFormResult<InferFormData<TSchema>, TSuccess, InferFormFieldTree<TSchema>>
}

export const nuxtFormInternals = {
  readBrowserCookie,
  readCookie,
  parseFlashedValidationPayload,
  getHttpFailureMessage,
  renderFormHttpFailure,
  createHttpHandledFormOptions,
  getValueAtPath,
  createArrayMutationView,
  createObjectMutationView,
  defineValueAccessor,
  syncValuesView,
}
