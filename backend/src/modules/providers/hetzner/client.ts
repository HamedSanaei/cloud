import { ProviderPermanentError, ProviderRetryableError, ProviderUnknownError } from '../../../lib/errors.js'
import { OutboundError } from '../../outbound/policy.js'

export type ApiObject = Record<string, unknown>
export const object = (value: unknown): ApiObject => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ApiObject : {}

/** Only status/code classifications cross this boundary; never bodies or headers. */
export class HetznerApiError extends ProviderPermanentError {
  constructor(readonly httpStatus: number, readonly providerCode: string, readonly capacity: boolean) {
    super(capacity ? 'Hetzner definitively rejected the request for capacity' : 'Hetzner rejected the request', {
      httpStatus, providerCode, definitiveRejection: true,
    })
  }
}

export class HetznerClient {
  constructor(private readonly baseUrl: string, private readonly token: string, private readonly fetcher: typeof fetch) {}

  async request(method: 'GET' | 'POST' | 'DELETE', path: string, body?: ApiObject, timeoutMs = 30_000): Promise<ApiObject> {
    let response: Response
    let payload: unknown
    try {
      response = await this.fetcher(`${this.baseUrl.replace(/\/+$/, '')}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      })
      if (method === 'DELETE' && response.status === 204) return {}
      payload = await response.json()
    } catch (error) {
      if (error instanceof OutboundError) {
        if (method !== 'GET') throw new ProviderUnknownError('ارتباط با هتزنر برقرار نشد و نتیجهٔ عملیات نامشخص است. ابتدا وضعیت عملیات را بررسی کنید.')
        throw new ProviderRetryableError('ارتباط با هتزنر برقرار نشد. کمی بعد دوباره تلاش کنید.', { failure: error.category })
      }
      if (method !== 'GET') throw new ProviderUnknownError('Hetzner mutation outcome is unknown; do not dispatch again')
      throw new ProviderRetryableError('Hetzner read request is unavailable', {
        failure: error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name) ? 'timeout' : 'network',
      })
    }
    const data = object(payload)
    if (!response.ok) {
      const rawCode = object(data.error).code
      // Allowlisted codes only: a provider error string may contain a credential.
      const knownCodes = ['resource_limit_exceeded', 'resource_unavailable', 'invalid_input', 'json_error', 'unsupported_error', 'unauthorized', 'forbidden', 'not_found', 'conflict', 'locked', 'rate_limit_exceeded', 'protected', 'action_failed', 'service_error', 'uniqueness_error']
      const code = typeof rawCode === 'string' && knownCodes.includes(rawCode) ? rawCode : 'unclassified'
      const capacity = (response.status === 403 && code === 'resource_limit_exceeded') || (response.status === 412 && code === 'resource_unavailable')
      if (capacity) throw new HetznerApiError(response.status, code, true)
      const definitive = [401, 403, 404, 409, 423].includes(response.status)
        || (response.status === 400 && code === 'json_error')
        || (response.status === 422 && ['invalid_input', 'unsupported_error'].includes(code))
      if (method !== 'GET' && !definitive) throw new ProviderUnknownError('Hetzner mutation outcome is unknown', { httpStatus: response.status })
      if (response.status === 429 || response.status >= 500 || response.status === 408) {
        throw new ProviderRetryableError('Hetzner read request is unavailable', { httpStatus: response.status })
      }
      throw new HetznerApiError(response.status, code, false)
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      if (method !== 'GET') throw new ProviderUnknownError('Hetzner mutation returned an invalid response')
      throw new ProviderRetryableError('Hetzner read returned an invalid response')
    }
    return data
  }

  async pages(path: string, key: string, { requirePagination = false } = {}): Promise<ApiObject[]> {
    const result: ApiObject[] = []
    let page = 1
    const visited = new Set<number>()
    while (true) {
      if (visited.has(page)) throw new ProviderRetryableError('Hetzner pagination was inconsistent')
      visited.add(page)
      const data = await this.request('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=50&page=${page}`)
      if (!Array.isArray(data[key])) throw new ProviderRetryableError('Hetzner read returned an invalid collection')
      result.push(...data[key].map(object))
      const pagination = object(object(data.meta).pagination)
      const next = pagination.next_page
      if (requirePagination && (pagination.page !== page || pagination.per_page !== 50 ||
        (next !== null && next !== page + 1) || (next === null && pagination.total_entries != null && pagination.total_entries !== result.length))) {
        throw new ProviderRetryableError('Hetzner did not provide complete pagination evidence')
      }
      if (next === null || next === undefined) break
      if (typeof next !== 'number' || !Number.isSafeInteger(next) || next <= page) throw new ProviderRetryableError('Hetzner pagination was inconsistent')
      page = next
    }
    return result
  }
}
