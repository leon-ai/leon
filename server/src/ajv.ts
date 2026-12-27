import addFormats from 'ajv-formats'
import Ajv, { type ErrorObject } from 'ajv'

export const ajv = addFormats(
  new Ajv({
    allErrors: true,
    verbose: true
  }),
  [
    'date-time',
    'time',
    'date',
    'email',
    'hostname',
    'ipv4',
    'ipv6',
    'uri',
    'uri-reference',
    'uuid',
    'uri-template',
    'json-pointer',
    'relative-json-pointer',
    'regex'
  ]
)

/**
 * A newer server may have saved settings this runtime does not understand.
 * Keep them on disk and report their paths without logging profile values.
 */
export function profileStartupErrors(
  errors: ErrorObject[],
  warn: (message: string) => void
): ErrorObject[] {
  return errors.filter((error) => {
    if (error.keyword !== 'additionalProperties') {
      return true
    }

    warn(`I don't recognize the profile setting ${error.instancePath}/${error.params['additionalProperty']}.`)

    return false
  })
}
