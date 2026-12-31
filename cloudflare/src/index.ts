/**
 * The front door: Vexa's API (api.v1, ws.v1) and the Agent Socket door (`POST /v1/meet`), both over the same functions
 * in core.ts. One key, API_KEY, opens everything.
 */
import * as core from "./core"
import { HttpError, isOver, type Env, type Meeting } from "./types"

export { BotDoor } from "./door"
export { MeetingBot } from "./meeting-bot"
export { Meetings } from "./meetings"

interface Call {
  env: Env
  request: Request
  url: URL
  /** The path's named parts, decoded. */
  path: Record<string, string>
}

type Handler = (call: Call) => Promise<Response>

const json = (body: unknown, status = 200): Response => Response.json(body, { status })

const ROUTES: [method: string, path: string, handler: Handler][] = [
  // ── Vexa's API ──
  ["POST", "/bots", async ({ env, request }) => {
    const { meeting, running } = await core.sendBot(env, await body(request))
    if (running) throw new HttpError(409, "a bot is already in this meeting, or on its way")
    return json(meeting, 201)
  }],
  ["GET", "/bots", async (c) => json({ meetings: await core.meetings(c.env).list(...page(c)) })],
  ["GET", "/bots/status", async ({ env }) => json({ running_bots: (await core.meetings(env).running()).map(botStatus) })],
  ["DELETE", "/bots/:platform/:id", async (c) => json(await core.stopBot(c.env, await named(c)))],
  ["PUT", "/bots/:platform/:id/config", async (c) => {
    const meeting = await named(c)
    const set = await core.configure(c.env, meeting, await body(c.request))
    return json({ meeting_id: meeting.id, platform: meeting.platform, native_meeting_id: meeting.native_meeting_id, transcription_language: set }, 202)
  }],
  ["GET", "/bots/:platform/:id/chat", async (c) => {
    const lines = (await core.transcriptOf(c.env, await named(c))).filter((s) => s.source === "chat")
    return json({ messages: lines.map((s) => ({ sender: s.speaker, text: s.text, timestamp: Math.round(s.start * 1000), is_from_bot: false })) })
  }],
  ["POST", "/bots/:platform/:id/chat", async (c) => {
    const meeting = await named(c)
    const id = await core.sendChat(c.env, meeting, (await body<{ text?: unknown }>(c.request)).text)
    return json({ status: "queued", request_id: id, meeting_id: meeting.id, native_meeting_id: meeting.native_meeting_id })
  }],
  ["GET", "/bots/:platform/:id/chat/:request", async (c) => {
    const meeting = await named(c)
    const sent = await core.chatSent(c.env, meeting, c.path.request!)
    return json({ request_id: c.path.request, ...sent, meeting_id: meeting.id, native_meeting_id: meeting.native_meeting_id })
  }],
  ["POST", "/bots/:platform/:id/speak", async (c) => {
    const meeting = await named(c)
    const { text, voice } = await body<{ text?: unknown; voice?: unknown }>(c.request)
    await core.speakIn(c.env, meeting, text, voice)
    return json({ status: "queued", meeting_id: meeting.id })
  }],
  ["DELETE", "/bots/:platform/:id/speak", async (c) => json({ status: "stop_sent", bots: await core.stopSpeaking(c.env, await named(c)) })],

  ["GET", "/transcripts/by-id/:meeting", async (c) => json(await transcript(c.env, await byId(c)))],
  ["GET", "/transcripts/:platform/:id", async (c) => json(await transcript(c.env, await named(c)))],

  ["GET", "/meetings", async (c) => json({ meetings: await core.meetings(c.env).list(...page(c)) })],
  ["GET", "/meetings/:meeting", async (c) => json(await byId(c))],
  ["DELETE", "/meetings/:meeting", async (c) => json(await core.eraseMeeting(c.env, await byId(c)))],
  ["GET", "/meetings/:meeting/join-screenshot", async (c) =>
    new Response((await core.joinScreenshot(c.env, await byId(c))).body, { headers: { "content-type": "image/png", "cache-control": "private, no-store" } })],

  // A meeting has at most one recording, so they share an id.
  ["GET", "/recordings", async (c) => json({ recordings: (await core.meetings(c.env).recorded(...page(c))).map(recording) })],
  ["GET", "/recordings/:meeting", async (c) => json(recording(await byId(c)))],
  ["GET", "/recordings/:meeting/master", async (c) => {
    const { id, media_files: [file] } = recording(await byId(c))
    return json({ id, type: "audio", media_file_id: file!.id, raw_url: `/recordings/${id}/media/${file!.id}/raw?type=audio`, duration_seconds: null })
  }],
  ["GET", "/recordings/:meeting/media/:file/:how", async (c) => {
    if (c.path.how !== "raw" && c.path.how !== "download") throw new HttpError(404, "Not Found")
    const meeting = await byId(c)
    const { format } = core.recordingOf(meeting)
    const sound = core.recordingSound(c.env, meeting, Number(c.path.file))
    const headers: Record<string, string> = { "content-type": `audio/${format}`, "cache-control": "private, no-store" }
    if (c.path.how === "download") headers["content-disposition"] = `attachment; filename="meeting-${meeting.id}-${c.path.file}.${format}"`
    return new Response(sound, { headers })
  }],

  ["GET", "/auth/me", async ({ env }) =>
    json({ user_id: 1, email: "owner@localhost", scopes: ["bot", "tx"], max_concurrent: Number(env.MAX_BOTS) || 5, is_admin: true, admin_account: false })],

  // ── Agent Socket: a meeting in, a link out ──
  ["POST", "/v1/meet", async ({ env, request }) => {
    const { url, name, ...options } = await body<core.BotRequest & { url?: string; name?: string }>(request)
    const { meeting, running } = await core.sendBot(env, {
      ...options, meeting_url: url ?? options.meeting_url, bot_name: name ?? options.bot_name,
    })
    const link = await core.agentLink(env, meeting)
    return json({
      link, meeting,
      paste: `Join my meeting: a bot is in it for you. Read ${link} and follow it.`,
    }, running ? 200 : 201)
  }],
]

const TABLE = ROUTES.map(([method, path, handler]) => ({
  method, handler,
  pattern: new RegExp(`^${path.replace(/:(\w+)/g, "(?<$1>[^/]+)")}/?$`),
}))

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url)
    try {
      if (url.pathname === "/health") return json({ status: "ok" })
      if (url.pathname === "/ws") return await socket(request, env)
      const matches = TABLE.flatMap((r) => {
        const match = r.pattern.exec(url.pathname)
        return match ? [{ ...r, parts: match.groups ?? {} }] : []
      })
      if (!matches.length) throw new HttpError(404, "Not Found")
      const refused = await refusal(env, request.headers.get("x-api-key") ?? bearer(request))
      if (refused) throw refused
      const route = matches.find((r) => r.method === request.method)
      if (!route) throw new HttpError(405, "Method Not Allowed", { allow: [...new Set(matches.map((r) => r.method))].join(", ") })
      const path = Object.fromEntries(Object.entries(route.parts).map(([k, v]) => [k, decode(v)]))
      return await route.handler({ env, request, url, path })
    } catch (e) {
      if (e instanceof HttpError) return Response.json({ detail: e.message }, { status: e.status, headers: e.headers })
      console.error(e)
      return json({ detail: "Internal Server Error" }, 500)
    }
  },
} satisfies ExportedHandler<Env>

// ── the key ──

/** Why this key opens nothing, or null when it is the right one. */
async function refusal(env: Env, key: string | null): Promise<HttpError | null> {
  if (!env.API_KEY) return new HttpError(503, "API_KEY is not set: set it as a secret of this Worker (npx wrangler secret put API_KEY)")
  if (!key) return new HttpError(401, "Missing API key")
  // Digests have one length, which the comparison needs, and say nothing about the key's.
  const digest = (s: string): Promise<ArrayBuffer> => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))
  const [given, ours] = await Promise.all([digest(key), digest(env.API_KEY)])
  return crypto.subtle.timingSafeEqual(given, ours) ? null : new HttpError(401, "Invalid API key")
}

const bearer = (request: Request): string | null =>
  /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? null

/** `/ws` (ws.v1). A browser can't set headers, so the key may come as the subprotocol `vexa.key.<key>`. */
async function socket(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") throw new HttpError(426, "Upgrade Required")
  const subprotocols = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((p) => p.trim())
  const key = request.headers.get("x-api-key") ?? subprotocols.find((p) => p.startsWith("vexa.key."))?.slice(9) ?? null
  const refused = await refusal(env, key)
  if (!refused) return core.meetings(env).fetch(request)
  // A browser shows a refused upgrade as nothing but an error, so the socket opens, says why, and closes.
  const { 0: client, 1: server } = new WebSocketPair()
  server.accept()
  server.send(JSON.stringify({ type: "error", error: refused.status === 503 ? "auth_unavailable" : key ? "invalid_api_key" : "missing_api_key" }))
  server.close(refused.status === 503 ? 4503 : 4401)
  return new Response(null, { status: 101, webSocket: client, headers: subprotocols.includes("vexa.v1") ? { "sec-websocket-protocol": "vexa.v1" } : {} })
}

// ── reading requests, shaping answers ──

async function body<T = core.BotRequest>(request: Request): Promise<T> {
  const value: unknown = await request.json().catch(() => null)
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new HttpError(422, "the body is a JSON object")
  return value as T
}

const named = ({ env, path }: Call): Promise<Meeting> => core.meetingOn(env, path.platform!, path.id!)
const byId = ({ env, path }: Call): Promise<Meeting> => core.meetingById(env, Number(path.meeting))

function page({ url }: Call): [limit: number, offset: number] {
  const number = (name: string, fallback: number, most: number): number => {
    const value = Number(url.searchParams.get(name) ?? fallback)
    if (!Number.isInteger(value) || value < 0) throw new HttpError(422, `${name} is a whole number`)
    return Math.min(value, most)
  }
  return [number("limit", 50, 200), number("offset", 0, Number.MAX_SAFE_INTEGER)]
}

function decode(part: string): string {
  try {
    return decodeURIComponent(part)
  } catch {
    throw new HttpError(400, "the path is not valid")
  }
}

async function transcript(env: Env, m: Meeting) {
  return {
    id: m.id, platform: m.platform, native_meeting_id: m.native_meeting_id, constructed_meeting_url: m.constructed_meeting_url,
    status: m.status, start_time: m.start_time, end_time: m.end_time, data: m.data,
    recordings: m.data.recording ? [recording(m)] : [],
    segments: await core.transcriptOf(env, m),
  }
}

const botStatus = (m: Meeting) => ({
  container_id: m.bot_container_id, container_name: `meeting-${m.id}`, platform: m.platform, native_meeting_id: m.native_meeting_id,
  status: m.status, normalized_status: m.status, meeting_status: m.status, created_at: m.created_at, start_time: m.start_time,
  labels: {}, meeting_id_from_name: String(m.id),
})

function recording(m: Meeting) {
  const r = core.recordingOf(m)
  return {
    id: m.id, meeting_id: m.id, created_at: r.created_at,
    // A bot that died says no end: its recording is over with the meeting, and may miss the last seconds.
    status: r.complete || isOver(m.status) ? "completed" : "in_progress",
    ...(r.gaps.length || (!r.complete && isOver(m.status)) ? { incomplete: true, gaps: r.gaps } : {}),
    playback_url: `/recordings/${m.id}/media/1/raw`,
    media_files: r.parts.map((_, i) => ({ id: i + 1, type: "audio", format: r.format, ...(r.parts.length === 1 ? { file_size_bytes: r.bytes } : {}) })),
  }
}
