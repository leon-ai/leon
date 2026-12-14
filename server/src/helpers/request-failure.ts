type RequestFailureReason = 'rate_limit' | 'authorization' | 'timeout' | 'connection' | 'unknown'

/**
 * Retain a safe failure category when a provider exception must be discarded.
 */
export class RequestFailure extends Error {
  public constructor(message: string, public readonly reason: RequestFailureReason) {
    super(message)
  }
}

/**
 * Classifies thrown errors using fixed codes and HTTP statuses only. Error bodies and messages stay local.
 */
export function classifyRequestFailure(error: unknown): RequestFailureReason {
  if (error instanceof RequestFailure) {
    return error.reason
  }

  const detail = error as {
    name?: string
    code?: string
    status?: number
    statusCode?: number
    response?: { status?: number }
  } | null
  const status = detail?.status ?? detail?.statusCode ?? detail?.response?.status

  if (status === 429) {
    return 'rate_limit'
  }
  if (status === 401 || status === 403) {
    return 'authorization'
  }
  if (status === 408 || status === 504 || detail?.name === 'TimeoutError' || detail?.code === 'ETIMEDOUT') {
    return 'timeout'
  }
  if (detail?.code === 'ECONNREFUSED' || detail?.code === 'ECONNRESET' || detail?.code === 'ENOTFOUND') {
    return 'connection'
  }

  return 'unknown'
}
