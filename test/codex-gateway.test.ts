import { afterEach, expect, test } from "bun:test"
import http from "node:http"
import { CodexGateway } from "../src/codex-gateway"

const servers: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((close) => close()))
})

async function upstreamServer(body: { last?: unknown }) {
  const server = http.createServer(async (request, response) => {
    if (request.url === "/models") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(
        JSON.stringify({
          models: [
            {
              slug: "opencode-go/deepseek-v4.1-flash",
              display_name: "DeepSeek V4.1 Flash",
              supported_reasoning_levels: [
                { effort: "low", description: "" },
                { effort: "high", description: "" },
                { effort: "max", description: "" },
              ],
            },
          ],
        }),
      )
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    body.last = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end("data: ok\n\n")
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  servers.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return `http://127.0.0.1:${port}`
}

test("DeepSeek keeps three display levels and maps the third to max", () => {
  const mapping = CodexGateway.mappingFor(["low", "high", "max"])
  expect(mapping.display).toEqual(["low", "high", "xhigh"])
  expect(mapping.toWire).toEqual({ low: "low", high: "high", xhigh: "max" })
})

test("five and six level models keep every level", () => {
  const beam = CodexGateway.mappingFor(["low", "medium", "high", "xhigh", "max"])
  expect(beam.display).toEqual(["low", "medium", "high", "xhigh", "ultra"])
  expect(beam.toWire.ultra).toBe("max")
  const muse = CodexGateway.mappingFor(["minimal", "low", "medium", "high", "xhigh", "max"])
  expect(muse.display).toHaveLength(6)
  expect(muse.toWire).toEqual({
    low: "minimal",
    medium: "low",
    high: "medium",
    xhigh: "high",
    ultra: "xhigh",
    persistent: "max",
  })
})

test("rewrites nested and top-level reasoning effort only for mapped levels", () => {
  const mapping = CodexGateway.mappingFor(["low", "high", "max"])
  expect(CodexGateway.rewriteBody({ model: "m", reasoning: { effort: "xhigh" } }, mapping)).toEqual({
    model: "m",
    reasoning: { effort: "max" },
  })
  expect(CodexGateway.rewriteBody({ reasoning_effort: "xhigh" }, mapping)).toEqual({ reasoning_effort: "max" })
  expect(CodexGateway.rewriteBody({ reasoning: { effort: "low" } }, mapping)).toEqual({ reasoning: { effort: "low" } })
})

test("gateway transforms the catalog and forwards rewritten responses", async () => {
  const body: { last?: unknown } = {}
  const upstream = await upstreamServer(body)
  const gateway = await CodexGateway.serve({
    port: 0,
    upstream,
    catalogURL: `${upstream}/models`,
  })
  servers.push(gateway.close)

  const catalog: unknown = await (await fetch(`${gateway.url}/models`)).json()
  expect(catalog).toMatchObject({
    models: [{ supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "xhigh" }] }],
  })

  const answer = await fetch(`${gateway.url}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "opencode-go/deepseek-v4.1-flash",
      reasoning: { effort: "xhigh" },
    }),
  })
  expect(answer.status).toBe(200)
  expect(await answer.text()).toBe("data: ok\n\n")
  expect(body.last).toEqual({
    model: "opencode-go/deepseek-v4.1-flash",
    reasoning: { effort: "max" },
  })
})
