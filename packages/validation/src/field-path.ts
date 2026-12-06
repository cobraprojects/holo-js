import { ValidationContractError } from './contracts-types'

export const UNSAFE_PATH_SEGMENTS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

function isFieldPathIndex(segment: string): boolean {
  const index = Number(segment)
  return Number.isSafeInteger(index) && index >= 0 && String(index) === segment
}

export function appendFieldPath(path: string, key: string | number): string {
  const segment = String(key)
  return (/^[A-Za-z_$][\w$-]*$/.test(segment) || isFieldPathIndex(segment))
    ? path ? `${path}.${segment}` : segment
    : `${path}[${JSON.stringify(segment)}]`
}

export function formatFieldPath(segments: readonly (string | number)[]): string {
  return segments.reduce<string>((path, key) => appendFieldPath(path, key), '')
}

export function parseFieldPath(path: string): readonly (string | number)[] {
  const segments: (string | number)[] = []
  let index = 0
  while (index < path.length) {
    if (path[index] === '.') {
      index += 1
      continue
    }
    let segment: string | number
    if (path[index] === '[') {
      if (path[index + 1] === '"') {
        const quoted = /^\["(?:[^"\\]|\\.)*"\]/.exec(path.slice(index))?.[0]
        if (!quoted) throw new ValidationContractError(`Invalid field path "${path}".`)
        const value: unknown = JSON.parse(quoted.slice(1, -1))
        if (typeof value !== 'string') throw new ValidationContractError(`Invalid field path "${path}".`)
        segment = value
        index += quoted.length
      } else {
        const close = path.indexOf(']', index + 1)
        if (close === -1) throw new ValidationContractError(`Invalid field path "${path}".`)
        const token = path.slice(index + 1, close).trim()
        if (!token) throw new ValidationContractError(`Invalid field path "${path}".`)
        segment = isFieldPathIndex(token) ? Number(token) : token
        index = close + 1
      }
    } else {
      let end = index
      while (end < path.length && path[end] !== '.' && path[end] !== '[') end += 1
      const token = path.slice(index, end).trim()
      if (!token || token.includes(']')) throw new ValidationContractError(`Invalid field path "${path}".`)
      segment = isFieldPathIndex(token) ? Number(token) : token
      index = end
    }
    if (String(segment).split('.').some(part => UNSAFE_PATH_SEGMENTS.has(part.trim()))) {
      throw new ValidationContractError(`Unsafe path segment "${segment}" in "${path}".`)
    }
    segments.push(segment)
  }
  return segments
}

export function normalizeFieldPath(path: string): string {
  return formatFieldPath(parseFieldPath(path))
}

export function isFieldPathWithin(path: string, parent: string): boolean {
  return path === parent || path.startsWith(`${parent}.`) || path.startsWith(`${parent}[`)
}
