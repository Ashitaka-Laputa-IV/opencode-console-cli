export * as CodexGateway from "./codex-gateway"

import http from "node:http"

/** Codex's default display values. Effort values outside this set are filtered by Codex Desktop. */
const SAFE = ["low", "medium", "high", "xhigh"] as const
/** Extra display values verified to render when a model has more than four levels. */
const EXTENDED = ["low", "medium", "high", "xhigh", "ultra", "persistent", "max"] as const

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const isRecordArray = (value: unknown): value is Record<string, unknown>[] =>
  Array.isArray(value) && value.every(isRecord)

export interface Mapping {
  /** Display levels advertised to Codex, in ascending order. */
  readonly display: readonly string[]
  /** Display level -> real OpenCode Go effort. */
  readonly toWire: Readonly<Record<string, string>>
}

function combinations<T>(items: readonly T[], size: number): T[][] {
  if (size === 0) return [[]]
  if (items.length < size) return []
  return items.flatMap((item, index) => combinations(items.slice(index + 1), size - 1).map((rest) => [item, ...rest]))
}

/**
 * Picks display slots for a model's real effort ladder. Keeps real names where possible; for more than four
 * levels uses the extended renderable ladder so no level is hidden.
 */
export function mappingFor(real: readonly string[]): Mapping {
  if (real.length === 0) return { display: [], toWire: {} }
  const slots =
    real.length <= SAFE.length
      ? combinations(SAFE, real.length).reduce(
          (best, candidate) => {
            const score = candidate.reduce((sum, slot, index) => sum + (slot === real[index] ? 1 : 0), 0)
            return score > best.score ? { score, candidate } : best
          },
          { score: -1, candidate: [] as readonly string[] },
        ).candidate
      : EXTENDED.slice(0, Math.min(real.length, EXTENDED.length))
  const toWire = Object.fromEntries(
    slots.flatMap((slot, index) => (real[index] === undefined ? [] : [[slot, real[index]]])),
  )
  return { display: slots, toWire }
}

/** Rewrites the effort fields in an OpenAI Responses request body, in place-safe form. */
export function rewriteBody(body: unknown, mapping: Mapping): unknown {
  if (!isRecord(body)) return body
  const value = structuredClone(body)
  const rewrite = (effort: unknown) =>
    typeof effort === "string" && mapping.toWire[effort] !== undefined ? mapping.toWire[effort] : effort
  if (typeof value.reasoning_effort === "string") value.reasoning_effort = rewrite(value.reasoning_effort)
  const reasoning = value.reasoning
  if (isRecord(reasoning) && typeof reasoning.effort === "string") reasoning.effort = rewrite(reasoning.effort)
  return value
}

export interface ServeOptions {
  readonly port?: number
  readonly host?: string
  readonly upstream: string
  readonly catalogURL: string
}

export interface Running {
  readonly url: string
  readonly port: number
  readonly close: () => Promise<void>
}

const forwarded = (headers: http.IncomingHttpHeaders) => {
  const out = new Headers()
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || name === "host" || name === "content-length" || name === "connection") continue
    out.set(name, Array.isArray(value) ? value.join(", ") : value)
  }
  return out
}

export async function serve(options: ServeOptions): Promise<Running> {
  const mappings = new Map<string, Mapping>()
  const upstream = options.upstream.replace(/\/+$/, "")
  const server = http.createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname
      const headers = forwarded(request.headers)
      if ((request.method === "GET" || request.method === "HEAD") && pathname === "/models") {
        const catalogResponse = await fetch(options.catalogURL, { method: "GET", headers })
        if (!catalogResponse.ok) {
          response.writeHead(catalogResponse.status, { "content-type": "application/json" })
          response.end(await catalogResponse.text())
          return
        }
        const raw: unknown = await catalogResponse.json()
        if (!isRecord(raw) || !isRecordArray(raw.models)) {
          response.writeHead(502, { "content-type": "application/json" })
          response.end(JSON.stringify({ error: { message: "catalog response has no models" } }))
          return
        }
        const catalog = raw
        for (const model of raw.models) {
          const slug = model.slug
          const levels = model.supported_reasoning_levels
          if (typeof slug !== "string" || !Array.isArray(levels)) continue
          const real = levels
            .map((level) => (isRecord(level) ? level.effort : undefined))
            .filter((effort): effort is string => typeof effort === "string")
          const mapping = mappingFor(real)
          mappings.set(slug, mapping)
          model.supported_reasoning_levels = mapping.display.map((effort, index) => ({
            effort,
            description:
              isRecord(levels[index]) && levels[index].description !== undefined
                ? String(levels[index].description)
                : "",
          }))
        }
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify(catalog))
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      let body = Buffer.concat(chunks)
      if (request.method === "POST" && pathname === "/responses" && body.length > 0) {
        try {
          const parsed: unknown = JSON.parse(body.toString("utf8"))
          if (isRecord(parsed)) {
            const model = typeof parsed.model === "string" ? parsed.model : undefined
            const mapping = model ? mappings.get(model) : undefined
            if (mapping) body = Buffer.from(JSON.stringify(rewriteBody(parsed, mapping)), "utf8")
          }
        } catch {
          // Non-JSON bodies pass through untouched; the upstream reports its own error.
        }
      }
      const target = `${upstream}${pathname}${new URL(request.url ?? "/", "http://127.0.0.1").search}`
      const init: RequestInit & { duplex?: "half" } = {
        method: request.method ?? "GET",
        headers,
        ...(request.method === "GET" || request.method === "HEAD" ? {} : { body }),
      }
      const upstreamResponse = await fetch(target, init)
      const outHeaders = new Headers(upstreamResponse.headers)
      outHeaders.delete("content-encoding")
      outHeaders.delete("content-length")
      response.writeHead(upstreamResponse.status, Object.fromEntries(outHeaders.entries()))
      if (upstreamResponse.body) {
        const reader = upstreamResponse.body.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          response.write(value)
        }
      }
      response.end()
    } catch (error) {
      if (!response.headersSent) response.writeHead(502, { "content-type": "application/json" })
      response.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }))
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => resolve())
  })
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : (options.port ?? 0)
  return {
    url: `http://${options.host ?? "127.0.0.1"}:${port}`,
    port,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  }
}
