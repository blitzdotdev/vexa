/** Whole meetings: Vexa's published image, their mock worker, and the Worker as deployed. */
import { execFile } from "node:child_process"
import { connect, createServer, type Socket } from "node:net"
import { promisify } from "node:util"
import { afterAll, afterEach, beforeAll, expect, inject, test } from "vitest"
import { api, ws } from "../contracts"

const base = inject("base")
const relay = inject("relay")

/** The Worker reaches the relay through here, so that a test can shut it off. */
let shut = false
const through = new Set<Socket>()
const door = createServer((here) => {
  if (shut) return void here.destroy()
  const there = connect(Number(new URL(relay).port), "localhost")
  for (const [a, b] of [[here, there], [there, here]] as const) {
    through.add(a)
    a.pipe(b).on("error", () => { /* its close follows */ })
    a.on("error", () => { /* its close follows */ }).on("close", () => { through.delete(a); b.destroy() })
  }
})
beforeAll(async () => { if (relay) await new Promise<void>((r) => door.listen(inject("relayDoor"), r)) })
afterAll(() => { for (const s of through) s.destroy(); door.close() })
const shutRelay = (now: boolean): void => {
  shut = now
  if (now) for (const s of through) s.destroy()
}

interface Answer { status: number; body: any }

async function call(method: string, path: string, body?: unknown, key = "test-key"): Promise<Answer> {
  const res = await fetch(base + path, {
    method, headers: { "x-api-key": key, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: res.status, body: await res.json() }
}

let made = 0
/** A Google Meet code nobody used in this run. */
const code = (): string => {
  const letters = String(made++).padStart(4, "0").replace(/\d/g, (d) => "abcdefghij"[Number(d)]!)
  return `tst-${letters}-abc`
}

async function send(scenario: string, options: object = {}): Promise<{ id: number; at: string }> {
  const native = code()
  const { status, body } = await call("POST", "/bots", { platform: "google_meet", native_meeting_id: native, bot_name: `mock:${scenario}`, ...options })
  expect(status, JSON.stringify(body)).toBe(201)
  api("MeetingResponse", body)
  return { id: body.id, at: `google_meet/${native}` }
}

async function until(id: number, ...statuses: string[]): Promise<any> {
  for (const end = Date.now() + 60_000; ;) {
    const { body } = await call("GET", `/meetings/${id}`)
    if (statuses.includes(body.status)) return body
    if (Date.now() > end || body.status === "completed" || body.status === "failed") {
      throw new Error(`waited for ${statuses.join("/")}, got ${JSON.stringify(body)}`)
    }
    await new Promise((r) => setTimeout(r, 200))
  }
}

// A test that fails leaves no bot behind to take the next one's place.
afterEach(async () => {
  for (const b of (await call("GET", "/bots/status")).body.running_bots) {
    await call("DELETE", `/bots/${b.platform}/${b.native_meeting_id}`)
    await until(Number(b.meeting_id_from_name), "completed", "failed")
  }
})

const docker = async (...args: string[]): Promise<string> => (await promisify(execFile)("docker", args)).stdout.trim()

/** Run code beside the bot, in its container, with the modules the bot has. */
async function beside(js: string): Promise<string> {
  // The newest container of ours is the meeting under test; its `-proxy` neighbour is Cloudflare's.
  const name = (await containers())[0]
  return docker("exec", "-w", "/app/meetings/bot", name!, "node", "--input-type=module", "-e", js)
}

/** Put messages on the bot's transcript stream, as its adapters do. */
const stream = (...payloads: object[]): Promise<string> => beside(`
  import { createClient } from "redis"
  const c = createClient({ url: "redis://127.0.0.1:6379" }); await c.connect()
  for (const p of ${JSON.stringify(payloads)}) await c.xAdd("transcription_segments", "*", { payload: JSON.stringify(p) })
  await c.quit()`)

function listen(subprotocols = ["vexa.v1", "vexa.key.test-key"]) {
  const socket = new WebSocket(`${base.replace("http", "ws")}/ws`, subprotocols)
  const frames: any[] = []
  socket.addEventListener("message", (e) => frames.push(JSON.parse(String(e.data))))
  const closed = new Promise<number>((r) => socket.addEventListener("close", (e) => r(e.code)))
  const opened = new Promise<void>((r) => socket.addEventListener("open", () => r()))
  return { socket, frames, closed, opened }
}

test("a meeting from start to end", async () => {
  const live = listen()
  await live.opened
  expect(live.socket.protocol).toBe("vexa.v1")
  const { id, at } = await send("continue", { recording_enabled: true })
  const [platform, native_id] = at.split("/")
  live.socket.send(JSON.stringify({ action: "subscribe", meetings: [{ platform, native_id }] }))

  const again = await call("POST", "/bots", { meeting_url: `https://meet.google.com/${native_id}` })
  expect(again.status).toBe(409)

  const over = await until(id, "completed")
  expect(over).toMatchObject({ completion_reason: "stopped", start_time: expect.any(String), end_time: expect.any(String) })
  const { body: transcript } = await call("GET", `/transcripts/${at}`)
  api("TranscriptionResponse", transcript)
  expect(transcript.segments.map((s: any) => [s.speaker, s.text])).toEqual([["Speaker A", "mock utterance 0"], ["Speaker B", "mock utterance 1"]])
  api("MeetingListResponse", (await call("GET", "/meetings")).body)

  await expect.poll(() => live.frames.filter((f) => f.type === "meeting.status" && f.meeting.id === id).map((f) => f.payload.status))
    .toEqual(["requested", "joining", "awaiting_admission", "active", "completed"])
  for (const f of live.frames) ws({ subscribed: "Subscribed", transcript: "Transcript", "meeting.status": "MeetingStatus" }[f.type as string]!, f)
  expect(live.frames.filter((f) => f.type === "transcript").flatMap((f) => f.confirmed.map((s: any) => s.text))).toEqual(["mock utterance 0", "mock utterance 1"])
  live.socket.close()

  // The mock's recording: a 16,044-byte WAV.
  const { body: { recordings } } = await call("GET", "/recordings")
  expect(recordings.find((r: any) => r.id === id)).toMatchObject({ status: "completed", media_files: [{ file_size_bytes: 16044 }] })
  const { body: master } = await call("GET", `/recordings/${id}/master`)
  const sound = await fetch(base + master.raw_url, { headers: { "x-api-key": "test-key" } })
  expect(sound.headers.get("content-type")).toBe("audio/wav")
  const bytes = new Uint8Array(await sound.arrayBuffer())
  expect(bytes.length).toBe(16044)
  expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe("RIFF")

  const { body: erased } = await call("DELETE", `/meetings/${id}`)
  api("MeetingResponse", erased)
  expect(erased.data.artifact_deletion.state).toBe("completed")
  expect((await call("GET", `/transcripts/${at}`)).body.segments).toEqual([])
  expect((await call("GET", `/recordings/${id}`)).status).toBe(404)
})

test("commands reach the bot, and stop ends it", async () => {
  // Every option at once: the bot refuses a configuration that breaks its contract, so being in the meeting is the proof.
  const { id, at } = await send("immediate-stop", {
    voice_agent_enabled: true, fast_transcription: true, language: "en", task: "transcribe", allowed_languages: ["en", "de"], chat_notice: "A bot is listening.", chat_notice_first: true,
    chat_stop_words: ["stop bot"], automatic_leave: { max_wait_for_admission: 60000, max_time_left_alone: 60000, no_one_joined_timeout: 60000, max_bot_time: 600000 },
  })
  expect((await call("POST", `/bots/${at}/chat`, { text: "too early" })).status).toBe(409)
  await until(id, "active")
  const { body: { running_bots } } = await call("GET", "/bots/status")
  api("BotStatusResponse", { running_bots })
  expect(running_bots).toHaveLength(1)
  expect(await beside('console.log(process.env.BOT_TRANSCRIPTION_LATENCY, process.env.BOT_TRANSCRIPT_RECONFIRM_SEC)')).toBe("low 0")

  expect(await call("POST", `/bots/${at}/speak`, { text: "hello there" })).toMatchObject({ status: 200, body: { status: "queued" } })
  await expect.poll(async () => (await call("GET", `/transcripts/${at}`)).body.segments.map((s: any) => s.text)).toEqual(["[mock spoke: hello there]"])
  expect(await call("PUT", `/bots/${at}/config`, { language: "fr" })).toMatchObject({ status: 202, body: { transcription_language: { language: "fr" } } })

  const { status, body: queued } = await call("POST", `/bots/${at}/chat`, { text: "hi all" })
  expect(status).toBe(200)
  api("ChatSendResponse", queued)
  const sent = (): Promise<Answer> => call("GET", `/bots/${at}/chat/${queued.request_id}`)
  expect((await sent()).body.status).toBe("queued")
  await stream({ type: "chat_send_result", meeting_id: id, id: queued.request_id, posted: false, reason: "not_landed" })
  api("ChatSendStatus", (await sent()).body)
  expect((await sent()).body).toMatchObject({ status: "failed", reason: "not_landed" })

  expect((await call("DELETE", `/meetings/${id}`)).status).toBe(409)
  api("MeetingResponse", (await call("DELETE", `/bots/${at}`)).body)
  expect(await until(id, "completed")).toMatchObject({ completion_reason: "stopped" })
  expect((await call("DELETE", `/bots/${at}`)).status).toBe(200)
  expect((await call("POST", `/bots/${at}/chat`, { text: "too late" })).status).toBe(404)
})

test("drafts, corrections and chat lines", async () => {
  const live = listen()
  await live.opened
  const { id, at } = await send("immediate-stop")
  await until(id, "active")
  live.socket.send(JSON.stringify({ action: "subscribe", meetings: [{ platform: "google_meet", native_id: at.split("/")[1], meeting_id: id }] }))
  await expect.poll(() => live.frames.filter((f) => f.type === "subscribed").length).toBe(1)
  const t = 1_790_000_000
  const line = (segment_id: string, text: string, completed: boolean, more: object = {}) =>
    ({ type: "transcription", meeting_id: id, segments: [{ segment_id, speaker: "Anna", speaker_key: "a", text, start: t, end: t + 1, completed, ...more }] })
  await stream(
    line("1", "Hel", false), line("1", "Hello", true), line("1", "Hel", false),
    line("2", "wrong", false), { type: "transcript_retract", meeting_id: id, segment_ids: ["2"] },
    line("3", "a link", true, { speaker: "Ben", speaker_key: "b", source: "chat", start: t + 5, end: t + 5 }),
  )
  const { body } = await call("GET", `/transcripts/${at}`)
  api("TranscriptionResponse", body)
  expect(body.segments.map((s: any) => [s.speaker, s.text, s.completed, s.absolute_start_time])).toEqual([
    ["Anna", "Hello", true, "2026-09-21T14:13:20.000Z"], ["Ben", "a link", true, "2026-09-21T14:13:25.000Z"],
  ])
  const { body: chat } = await call("GET", `/bots/${at}/chat`)
  api("ChatMessagesResponse", chat)
  expect(chat.messages).toEqual([{ sender: "Ben", text: "a link", timestamp: (t + 5) * 1000, is_from_bot: false }])
  await expect.poll(() => live.frames.filter((f) => f.type === "transcript").map((f) => [f.speaker, f.confirmed.map((s: any) => s.text), f.pending.map((s: any) => s.text)])).toEqual([
    ["Anna", [], ["Hel"]], ["Anna", ["Hello"], []], ["Anna", [], ["wrong"]], ["a", [], []], ["Ben", ["a link"], []],
  ])
  live.socket.close()

  // Vexa's own speech client, to Workers AI's stand-in: sound it can't read as FLAC comes again as WAV.
  const heard = JSON.parse(await beside(`
    import { TranscriptionClient } from "@vexa/transcribe-whisper"
    const c = new TranscriptionClient({ serviceUrl: "http://control.vexa.internal" })
    console.log("\\n" + JSON.stringify(await c.transcribe(new Float32Array(16000).map((_, i) => Math.sin(i / 10) / 2), "en")))`).then((out) => out.split("\n").at(-1)!))
  expect(heard).toMatchObject({ text: "hello", language: "en" })
  await call("DELETE", `/bots/${at}`)
  await until(id, "completed")
})

test("a bot that was told to leave is not hurried", async () => {
  const { id, at } = await send("", { bot_name: "slow to leave" })
  await until(id, "active")
  await call("DELETE", `/bots/${at}`)
  expect(await until(id, "completed")).toMatchObject({ completion_reason: "stopped", data: { reason: "in its own time" } })
})

test("a recording whose recorder had to start again is two files", async () => {
  const { id, at } = await send("immediate-stop")
  await until(id, "active")
  await beside(`
    const send = async (seq, sound, more = {}, final = false) => {
      const form = new FormData()
      form.set("metadata", new Blob([JSON.stringify({ format: "webm", ...more })], { type: "application/json" }))
      form.set("chunk_seq", String(seq)); form.set("is_final", String(final))
      form.set("file", new Blob([sound]), "recording.webm")
      const res = await fetch("http://control.vexa.internal/internal/recordings/upload", { method: "POST", body: form })
      if (!res.ok) throw new Error(await res.text())
    }
    const again = { parts: [{ chunk_seq: 0, started_at_ms: 1 }, { chunk_seq: 2, started_at_ms: 9 }], gaps: [{ start_ms: 5, end_ms: 9, reason: "recorder_error" }] }
    await send(0, "one-"); await send(1, "two"); await send(2, "three-", again); await send(3, "four", again); await send(1, "TWO")`)
  // 4 + 3 + 6 + 4: the chunk that came twice counts once.
  expect((await call("GET", `/meetings/${id}`)).body.data.recording).toMatchObject({ chunks: 4, bytes: 17 })
  expect((await call("GET", `/recordings/${id}`)).body).toMatchObject({ status: "in_progress", incomplete: true, media_files: [{ id: 1 }, { id: 2 }] })
  const file = async (n: number) => {
    const res = await fetch(`${base}/recordings/${id}/media/${n}/raw`, { headers: { "x-api-key": "test-key" } })
    return res.ok ? res.text() : res.status
  }
  expect([await file(1), await file(2), await file(3)]).toEqual(["one-TWO", "three-four", 404])
  // The bot never said that this was all.
  await call("DELETE", `/bots/${at}`)
  await until(id, "completed")
  expect((await call("GET", `/recordings/${id}`)).body).toMatchObject({ status: "completed", incomplete: true, gaps: [{ reason: "recorder_error" }] })
})

test("what is deleted stays deleted, also while the bot goes on sending", async () => {
  const { id, at } = await send("", { platform: undefined, native_meeting_id: undefined, meeting_url: "https://zoom.us/j/81234567890?pwd=s3cret", bot_name: "talks on" })
    .then(({ id }) => ({ id, at: "zoom/81234567890" }))
  await until(id, "completed")
  const stored = async (): Promise<string[]> => (await (await fetch(`${base}/test/bucket`)).json() as string[]).filter((key) => key.startsWith(`meetings/${id}/`))
  await expect.poll(async () => (await stored()).length).toBeGreaterThan(10)
  const { status, body } = await call("DELETE", `/meetings/${id}`)
  expect(status).toBe(200)
  api("MeetingResponse", body)
  for (let i = 0; i < 8; i++) {
    const now = (await call("GET", `/meetings/${id}`)).body
    expect(now.data).toMatchObject({ artifact_deletion: { state: "completed" }, recording: null, join_screenshot: null })
    expect(JSON.stringify(now)).not.toContain("s3cret")
    expect((await call("GET", `/transcripts/${at}`)).body.segments).toEqual([])
    expect(await stored()).toEqual([])
    await new Promise((r) => setTimeout(r, 400))
  }
})

test("a bot stopped before it is in the meeting", async () => {
  const { id, at } = await send("immediate-stop")
  expect((await call("DELETE", `/bots/${at}`)).body.status).toBe("stopping")
  const asked = Date.now()
  expect(await until(id, "completed", "failed")).toMatchObject({ completion_reason: "stopped" })
  expect(Date.now() - asked).toBeLessThan(20_000)
  // The link is free again, and is a new meeting.
  const next = await call("POST", "/bots", { platform: "google_meet", native_meeting_id: at.split("/")[1], bot_name: "mock:normal" })
  expect(next.status).toBe(201)
  expect(next.body.id).toBeGreaterThan(id)
  await until(next.body.id, "completed")
})

/** The containers of our bots, without Cloudflare's `-proxy` neighbours. */
const containers = async (): Promise<string[]> =>
  (await docker("ps", "--format", "{{.Names}}")).split("\n").filter((n) => n.includes("vexa-e2e-MeetingBot") && !n.endsWith("-proxy"))

test("a bot stopped while it is being sent doesn't go", { repeats: Number(process.env.REPEATS ?? 0) }, async () => {
  // A bot's container ends a moment after its report: the one of the test before.
  await expect.poll(containers).toEqual([])
  const native = code()
  const sending = call("POST", "/bots", { platform: "google_meet", native_meeting_id: native, bot_name: "mock:immediate-stop" })
  let stopped: Answer
  do stopped = await call("DELETE", `/bots/google_meet/${native}`)
  while (stopped.status === 404)
  const { body } = await sending
  const over = await until(body.id, "failed", "completed")
  expect(over.completion_reason).toBe("stopped")
  // No container of ours starts after it.
  for (let i = 0; i < 10; i++) {
    expect(await containers()).toEqual([])
    await new Promise((r) => setTimeout(r, 300))
  }
})

test("a bot that isn't let in, one that crashes, and one whose container dies", async () => {
  const rejected = await send("reject")
  const crashed = await send("crash")
  expect((await call("POST", "/bots", { platform: "google_meet", native_meeting_id: code() })).status).toBe(429)
  api("MeetingResponse", await until(rejected.id, "failed"))
  expect(await until(rejected.id, "failed")).toMatchObject({ completion_reason: "awaiting_admission_rejected" })
  expect(await until(crashed.id, "failed")).toMatchObject({ failure_stage: "active" })

  const killed = await send("immediate-stop")
  await until(killed.id, "active")
  const name = (await containers())[0]
  await docker("kill", name!)
  const over = await until(killed.id, "failed")
  api("MeetingResponse", over)
  expect(over).toMatchObject({ completion_reason: "join_failure", failure_stage: "active" })
})

test("the key, and requests that ask for what isn't there", async () => {
  expect(await call("GET", "/bots", undefined, "wrong")).toEqual({ status: 401, body: { detail: "Invalid API key" } })
  expect((await fetch(`${base}/bots`)).status).toBe(401)
  expect((await fetch(`${base}/bots`, { headers: { authorization: "Bearer test-key" } })).status).toBe(200)
  api("AuthMeResponse", (await call("GET", "/auth/me")).body)
  for (const [protocols, error] of [[["vexa.v1"], "missing_api_key"], [["vexa.v1", "vexa.key.no"], "invalid_api_key"]] as const) {
    const refused = listen([...protocols])
    expect(await refused.closed).toBe(4401)
    expect(refused.frames).toEqual([{ type: "error", error }])
    ws("Error", refused.frames[0])
  }
  const live = listen()
  await live.opened
  for (const text of ["{", '{"action":"dance"}', '{"action":"subscribe"}']) live.socket.send(text)
  await expect.poll(() => live.frames.map((f) => f.error)).toEqual(["invalid_json", "unknown_action", "invalid_subscribe_payload"])
  live.socket.close()

  expect((await call("GET", "/transcripts/google_meet/zzz-zzzz-zzz")).status).toBe(404)
  expect((await call("GET", "/meetings/nope")).status).toBe(404)
  expect((await call("PATCH", "/bots")).status).toBe(405)
  expect(await call("POST", "/bots", { meeting_url: "https://meet.google.com/abc-defg-hij", authenticated: true }))
    .toEqual({ status: 422, body: { detail: "not supported here: authenticated" } })
  expect((await call("POST", "/bots", { meeting_url: "https://meet.google.com/abc-defg-hij", bot_name: 7 })).status).toBe(422)
  expect((await call("POST", "/bots", { meeting_url: "https://meet.google.com/abc-defg-hij", chat_notice_first: true })).status).toBe(422)
})

test.skipIf(!relay)("an agent in the meeting through its link", async () => {
  const native = code()
  const ask = { url: `https://meet.google.com/${native}`, name: "mock:immediate-stop", voice_agent_enabled: true }
  const { status, body } = await call("POST", "/v1/meet", ask)
  expect(status, JSON.stringify(body)).toBe(201)
  const link = body.link.replace(/\/agents\.md$/, "")
  expect(body.paste).toContain(body.link)
  expect(await call("POST", "/v1/meet", ask)).toMatchObject({ status: 200, body: { link: body.link } })

  expect(await (await fetch(body.link)).text()).toContain(`https://meet.google.com/${native}`)
  const tool = async (path: string, args: object = {}): Promise<Answer> => {
    const res = await fetch(link + path, { method: "POST", body: JSON.stringify(args) })
    const body = await res.text()
    return { status: res.status, body: res.headers.get("content-type")?.includes("json") ? JSON.parse(body) : body }
  }
  expect((await tool("/chat", { text: "too early" })).status).toBe(409)
  await until(body.meeting.id, "active")

  const read: any[] = []
  let last = 0
  const next = async (): Promise<string[]> => {
    const answer = await (await fetch(`${link}/read?after=${last}&wait=true`)).json() as { messages: any[]; last: number }
    last = answer.last
    read.push(...answer.messages.map((m) => [m.by, m.text]))
    return read
  }
  const say = (segment_id: string, speaker: string, text: string, source?: string) => ({
    type: "transcription", meeting_id: 1, segments: [{ segment_id, speaker, text, start: 1_790_000_000 + Number(segment_id), end: 1_790_000_001, completed: true, source }],
  })
  await expect.poll(next, { timeout: 20_000 }).toContainEqual(["mock:immediate-stop (bot)", expect.stringContaining("The bot is in the meeting.")])
  await stream(say("1", "Anna", "Shall we start?"), say("2", "Anna", "Yes."), say("3", "Ben", "One moment.", "chat"))
  await expect.poll(next, { timeout: 20_000 }).toContainEqual([null, "Anna: Shall we start?\nAnna: Yes.\nBen (chat): One moment."])

  expect((await tool("/speak", { text: "I am here." })).body).toBe("queued")
  await expect.poll(async () => (await tool("/transcript", { after: 3 })).body.lines?.map((l: any) => l.text)).toEqual(["[mock spoke: I am here.]"])
  expect((await tool("/transcript")).body).toMatchObject({ last: 4, lines: [{ n: 1, by: "Anna", text: "Shall we start?" }, {}, { chat: true }, {}] })
  expect((await tool("/status")).body).toMatchObject({ status: "active" })
  // An agent that listens has a line the moment it is finished; one that listens in vain gets an empty answer, not a task.
  const listening = [tool("/listen", { after: 4 }), tool("/listen")]
  await new Promise((r) => setTimeout(r, 1000))
  const at = Date.now()
  await stream(say("44", "Ben", "Quick\nquestion.", "chat"))
  // Word for word: the relay adds nothing to it, however much was said before.
  for (const heard of listening) expect(await heard).toEqual({ status: 200, body: "last=5\nBen (chat): Quick question.\n" })
  expect(Date.now() - at).toBeLessThan(1500)
  expect(await tool("/listen", { after: 5 })).toEqual({ status: 200, body: "last=5\n" })
  expect((await tool("/listen", { after: "4" })).body).toBe("last=5\nBen (chat): Quick question.\n")
  expect((await tool("/listen", { after: "last=4" })).status).toBe(400)
  // A line taken back leaves its number behind: an agent that read up to 6 still gets the next one.
  await stream(say("5", "Anna", "Never mind."), { type: "transcript_retract", meeting_id: 1, segment_ids: ["5"] }, say("6", "Anna", "Next topic."))
  expect((await tool("/transcript", { after: 6 })).body).toMatchObject({ last: 7, lines: [{ n: 7, text: "Next topic." }] })

  expect((await tool("/leave")).body.status).toBe("stopping")
  await until(body.meeting.id, "completed")
  await expect.poll(async () => (await tool("/status")).body).toMatchObject({ status: "completed", why: "stopped" })
  expect((await tool("/listen", { after: 7 })).body).toBe("last=7 over\n")
  await expect.poll(async () => (await next()).join("\n"), { timeout: 20_000 }).toContain("The meeting is over")
  expect((await call("POST", "/v1/meet", { url: "https://example.com" })).status).toBe(422)
})

test.skipIf(!relay)("a meeting deleted while the relay can't be reached is gone from the relay too, once it can", async () => {
  const { status, body } = await call("POST", "/v1/meet", { url: `https://meet.google.com/${code()}`, name: "mock:immediate-stop" })
  expect(status, JSON.stringify(body)).toBe(201)
  const { id } = body.meeting
  await until(id, "active")
  await stream({ type: "transcription", meeting_id: id, segments: [{ segment_id: "1", speaker: "Anna", text: "a secret", start: 1, end: 2, completed: true }] })
  // Straight to the relay, as an agent anywhere would.
  const read = async (): Promise<string> => (await fetch(body.link.replace(/^http:\/\/[^/]+/, relay).replace("/agents.md", "/read?after=0"))).text()
  await expect.poll(read, { timeout: 20_000 }).toContain("a secret")
  await call("DELETE", `/bots/google_meet/${body.meeting.native_meeting_id}`)
  await until(id, "completed")

  shutRelay(true)
  try {
    const deleted = await call("DELETE", `/meetings/${id}`)
    expect(deleted).toMatchObject({ status: 200, body: { data: { artifact_deletion: { state: "pending" } } } })
    api("MeetingResponse", deleted.body)
    expect(await read()).toContain("a secret")
  } finally {
    shutRelay(false)
  }
  await expect.poll(async () => (await call("GET", `/meetings/${id}`)).body.data.artifact_deletion.state, { timeout: 60_000, interval: 500 }).toBe("completed")
  expect(await read()).toContain("app_offline")
  // Deleting again changes nothing.
  expect((await call("DELETE", `/meetings/${id}`)).body.data.artifact_deletion.state).toBe("completed")
})
