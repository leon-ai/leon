import { Type } from '@sinclair/typebox'

export const TELEMETRY_DAY_MS = 86_400_000
export const identifier = Type.String({ pattern: '^[a-f0-9]{64}$' })
export const version = Type.String({ pattern: '^(?:(?:unknown|mixed)|\\d{1,5}\\.\\d{1,5}\\.\\d{1,5}(?:-(?:alpha|beta|rc)(?:\\.\\d{1,5}){0,3})?)$' })
export const serverOS = Type.Union([Type.Literal('linux'), Type.Literal('darwin'), Type.Literal('win32'), Type.Literal('other')])
export const reportedAt = Type.Integer({ minimum: 0, maximum: 100_000 * TELEMETRY_DAY_MS })
