/** The Redis stand-in, spoken to by the client library the bot uses (node-redis 4). */
import { spawn, type ChildProcess } from "node:child_process"
import { createServer, type Server } from "node:http"
import { createConnection } from "node:net"
import { once } from "node:events"
import type { AddressInfo } from "node:net"
import { createClient } from "redis"
import { afterAll, beforeAll, expect, test } from "vitest"
import { parseCommand } from "../container/redis-shim.mjs"

const REDIS = 16379
const SHIM = 17070
let shim: ChildProcess
let control: Server
let entries: Record<string, unknown>[] = []
let status = 200

beforeAll(async () => {
  control = createServer(async (req, res) => {
    let body = ""
    for await (const part of req) body += part
    if (status === 200) entries.push(JSON.parse(body))
    res.writeHead(status).end(JSON.stringify({ id: `${entries.length}-0`, receivers: 0 }))
  }).listen(0, "127.0.0.1")
  await once(control, "listening")
  shim = spawn("node", ["container/redis-shim.mjs"], {
    env: { ...process.env, CONTROL_URL: `http://127.0.0.1:${(control.address() as AddressInfo).port}`, SHIM_REDIS_PORT: String(REDIS), SHIM_PORT: String(SHIM) },
    stdio: ["ignore", "pipe", "inherit"],
  })
  for (let seen = ""; !seen.includes("commands on");) seen += String((await once(shim.stdout!, "data"))[0])
})
afterAll(() => { shim.kill(); control.close() })

const client = async () => {
  const c = createClient({ url: `redis://bot:pw@127.0.0.1:${REDIS}/0`, socket: { reconnectStrategy: false } })
  c.on("error", () => { /* the assertion is on the call */ })
  await c.connect()
  return c
}
const publish = (body: unknown) =>
  fetch(`http://127.0.0.1:${SHIM}/publish`, { method: "POST", body: JSON.stringify(body) }).then((r) => r.json())

test("the bot's six commands", async () => {
  const c = await client()
  expect(await c.ping()).toBe("PONG")
  const payload = JSON.stringify({ text: "Grüße 👋\r\n$5" })
  expect(await c.xAdd("transcription_segments", "*", { payload, sig: "x" })).toBe("1-0")
  expect(await c.publish("tc:meeting:1:mutable", "live")).toBe(0)
  expect(entries).toEqual([
    { op: "xadd", stream: "transcription_segments", fields: { payload, sig: "x" } },
    { op: "publish", channel: "tc:meeting:1:mutable", message: "live" },
  ])
  const heard: string[] = []
  await c.subscribe("bot_commands:meeting:1", (m) => heard.push(m))
  expect(await publish({ channel: "bot_commands:meeting:1", message: "leave ✓" })).toEqual({ receivers: 1 })
  expect(await publish({ channel: "bot_commands:meeting:2", message: "x" })).toEqual({ receivers: 0 })
  await expect.poll(() => heard).toEqual(["leave ✓"])
  await c.unsubscribe("bot_commands:meeting:1")
  expect(await publish({ channel: "bot_commands:meeting:1", message: "x" })).toEqual({ receivers: 0 })
  await c.quit()
})

test("replies keep the order of the commands", async () => {
  entries = []
  const c = await client()
  const ids = await Promise.all(Array.from({ length: 50 }, (_, i) => c.xAdd("transcription_segments", "*", { payload: String(i) })))
  expect(ids).toEqual(Array.from({ length: 50 }, (_, i) => `${i + 1}-0`))
  expect(entries.map((e) => (e.fields as { payload: string }).payload)).toEqual(ids.map((_, i) => String(i)))
  await c.quit()
})

test("what the control plane did not take is an error, so the bot sends it again", async () => {
  const c = await client()
  status = 503
  await expect(c.xAdd("transcription_segments", "*", { payload: "x" })).rejects.toThrow("503")
  status = 200
  await expect(c.xAdd("transcription_segments", "*", { payload: "x" })).resolves.toMatch(/-0$/)
  await expect(c.get("key")).rejects.toThrow("unknown command")
  await c.quit()
})

test("a connection that goes away is no subscriber any more", async () => {
  const c = await client()
  await c.subscribe("bot_commands:meeting:9", () => { /* not read */ })
  await c.disconnect()
  await expect.poll(() => publish({ channel: "bot_commands:meeting:9", message: "x" })).toEqual({ receivers: 0 })
})

test("a command cut anywhere is put together again; what isn't Redis is refused", async () => {
  const whole = Buffer.from("*2\r\n$4\r\nPING\r\n$5\r\nh\u00e9ll\r\n")
  for (let cut = 1; cut < whole.length; cut++) expect(parseCommand(whole.subarray(0, cut))).toBeNull()
  expect(parseCommand(whole)).toEqual({ args: ["PING", "héll"], next: whole.length })
  const socket = createConnection(REDIS, "127.0.0.1")
  socket.write("GET / HTTP/1.1\r\n\r\n")
  expect(String((await once(socket, "data"))[0])).toMatch(/^-ERR protocol error/)
})
