/**
 * The raw fetch the TUI exposes beside its SDK client. Components use it for
 * routes the generated client does not cover (the canonical Inspector and the
 * canonical approval decision among them). It must carry the same headers as
 * the client, or an attached TUI with a server password gets 401 on exactly
 * the requests that show and decide approvals. Headers a caller sets win.
 */
export function withDefaultHeaders(base: typeof fetch, headers?: HeadersInit): typeof fetch {
  const defaults = new Headers(headers)
  if ([...defaults.keys()].length === 0) return base
  const wrapped = (input: RequestInfo | URL, init?: RequestInit) => {
    const merged = new Headers(input instanceof Request ? input.headers : undefined)
    new Headers(init?.headers).forEach((value, key) => merged.set(key, value))
    defaults.forEach((value, key) => {
      if (!merged.has(key)) merged.set(key, value)
    })
    return base(input, { ...init, headers: merged })
  }
  return Object.assign(wrapped, { preconnect: base.preconnect }) as typeof fetch
}
