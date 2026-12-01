import type { SystemMessage } from '@earendil-works/pi-ai'
import { isObject } from './value'

function isTextContent(value: unknown): boolean {
  return isObject(value)
    && value.type === 'text'
    && typeof value.text === 'string'
    && (value.textSignature === undefined || typeof value.textSignature === 'string')
}

function isToolDefinition(value: unknown): boolean {
  return isObject(value)
    && typeof value.name === 'string'
    && typeof value.description === 'string'
    && isObject(value.parameters)
    && (value.constrainedSampling === undefined || isConstrainedSampling(value.constrainedSampling))
}

function isToolReference(value: unknown): boolean {
  return isObject(value) && typeof value.name === 'string'
}

function isConstrainedSampling(value: unknown): boolean {
  if (value === false) return true
  if (!isObject(value)) return false
  if (value.type === 'json_schema') return value.strict === 'prefer' || value.strict === 'require'
  return value.type === 'grammar'
    && isObject(value.variants)
    && Object.values(value.variants).every(variant => typeof variant === 'string')
}

/** 在交给 Pi 原生重放 helper 前校验当前 SystemMessage 契约。 */
export function isPiSystemMessage(value: unknown): value is SystemMessage {
  if (!isObject(value) || value.role !== 'system') return false
  if (typeof value.timestamp !== 'number' || !Number.isFinite(value.timestamp)) return false
  if (!(typeof value.content === 'string'
    || Array.isArray(value.content) && value.content.every(isTextContent))) return false

  if (value.sections !== undefined) {
    if (!isObject(value.sections)) return false
    if (!Object.values(value.sections).every(section => typeof section === 'string' || section === null)) return false
  }
  if (value.toolsAdded !== undefined
    && (!Array.isArray(value.toolsAdded) || !value.toolsAdded.every(isToolDefinition))) return false
  if (value.toolsRemoved !== undefined
    && (!Array.isArray(value.toolsRemoved) || !value.toolsRemoved.every(isToolReference))) return false
  return true
}
