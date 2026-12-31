/**
 * The list of meetings, and the live sockets (ws.v1). One Durable Object for the deployment: being the only writer, it
 * can promise one bot per meeting.
 */
import { DurableObject } from "cloudflare:workers"
import { withoutPasscode } from "./meeting-url"
import { isOver, type Env, type Meeting, type MeetingData, type MeetingPatch, type Platform } from "./types"

type Row = Omit<Meeting, "data"> & { data: string }

/** What a socket asked for, kept with it so that it survives this object leaving memory. */
interface Listener {
  meetings: number[]
  accountStatus: boolean
}

const now = (): string => new Date().toISOString()

export class Meetings extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meetings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL DEFAULT 1,
      platform TEXT NOT NULL, native_meeting_id TEXT NOT NULL, constructed_meeting_url TEXT NOT NULL,
      status TEXT NOT NULL, bot_container_id TEXT, start_time TEXT, end_time TEXT,
      completion_reason TEXT, failure_stage TEXT, data TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`)
    this.sql.exec("CREATE INDEX IF NOT EXISTS by_native ON meetings (platform, native_meeting_id, id)")
  }

  /** A new meeting; or the running one on the same link; or neither, when `limit` bots are running. */
  create(
    ask: { platform: Platform; nativeId: string; url: string; data: MeetingData }, limit: number,
  ): { created?: Meeting; running?: Meeting } {
    const latest = this.latest(ask.platform, ask.nativeId)
    if (latest && !isOver(latest.status)) return { running: latest }
    if (this.running().length >= limit) return {}
    const at = now()
    const row = this.sql.exec<Row & Record<string, SqlStorageValue>>(
      `INSERT INTO meetings (platform, native_meeting_id, constructed_meeting_url, status, data, created_at, updated_at)
       VALUES (?, ?, ?, 'requested', ?, ?, ?) RETURNING *`,
      ask.platform, ask.nativeId, ask.url, JSON.stringify(ask.data), at, at,
    ).one()
    const created = meeting(row)
    this.tellStatus(created)
    return { created }
  }

  /**
   * Change a meeting. A meeting that is over stays over: only its data can still change; and one whose words were deleted
   * takes nothing more from its bot. Null: no such meeting.
   */
  update(id: number, patch: MeetingPatch): Meeting | null {
    const before = this.get(id)
    if (!before) return null
    const { data, ...fields } = patch
    if (before.data.artifact_deletion && !data?.artifact_deletion) return before
    const after: Meeting = {
      ...before, ...(isOver(before.status) ? {} : fields), data: { ...before.data, ...data }, updated_at: now(),
    }
    if (after.status === "active") after.start_time ??= after.updated_at
    if (isOver(after.status)) after.end_time ??= after.updated_at
    if (after.data.artifact_deletion) after.constructed_meeting_url = withoutPasscode(after.constructed_meeting_url)
    this.sql.exec(
      `UPDATE meetings SET status = ?, constructed_meeting_url = ?, bot_container_id = ?, start_time = ?, end_time = ?, completion_reason = ?,
       failure_stage = ?, data = ?, updated_at = ? WHERE id = ?`,
      after.status, after.constructed_meeting_url, after.bot_container_id, after.start_time, after.end_time, after.completion_reason,
      after.failure_stage, JSON.stringify(after.data), after.updated_at, id,
    )
    if (after.status !== before.status) this.tellStatus(after)
    return after
  }

  get(id: number): Meeting | null {
    return this.read("WHERE id = ?", id)[0] ?? null
  }

  /** The newest meeting on a link: a link is used again, each time as a new meeting. */
  latest(platform: string, nativeId: string): Meeting | null {
    return this.read("WHERE platform = ? AND native_meeting_id = ? ORDER BY id DESC LIMIT 1", platform, nativeId)[0] ?? null
  }

  list(limit: number, offset: number): Meeting[] {
    return this.read("ORDER BY id DESC LIMIT ? OFFSET ?", limit, offset)
  }

  running(): Meeting[] {
    return this.read("WHERE status NOT IN ('completed', 'failed') ORDER BY id DESC")
  }

  recorded(limit: number, offset: number): Meeting[] {
    return this.read("WHERE json_extract(data, '$.recording') IS NOT NULL ORDER BY id DESC LIMIT ? OFFSET ?", limit, offset)
  }

  private read(where: string, ...args: SqlStorageValue[]): Meeting[] {
    return this.sql.exec<Row & Record<string, SqlStorageValue>>(`SELECT * FROM meetings ${where}`, ...args)
      .toArray().map(meeting)
  }

  // ── live sockets ──

  /** The Worker has checked the key. */
  override fetch(request: Request): Response {
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server)
    server.serializeAttachment({ meetings: [], accountStatus: true } satisfies Listener)
    const subprotocol = request.headers.get("sec-websocket-protocol")?.split(",").some((p) => p.trim() === "vexa.v1")
    return new Response(null, {
      status: 101, webSocket: client, headers: subprotocol ? { "sec-websocket-protocol": "vexa.v1" } : {},
    })
  }

  override webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): void {
    const refuse = (error: string): void => ws.send(JSON.stringify({ type: "error", error }))
    let ask: { action?: unknown; meetings?: unknown; streams?: unknown; account_status?: unknown }
    try {
      ask = JSON.parse(String(raw))
      if (typeof ask !== "object" || ask === null) throw new Error()
    } catch {
      return refuse("invalid_json")
    }
    if (ask.action !== "subscribe" && ask.action !== "unsubscribe") return refuse("unknown_action")
    const invalid = `invalid_${ask.action}_payload`
    const streams = ask.streams ?? ["transcript"]
    if (!Array.isArray(ask.meetings) || !Array.isArray(streams) || String(streams) !== "transcript") return refuse(invalid)
    if (ask.account_status !== undefined && ask.account_status !== false) return refuse(invalid)

    const listener = ws.deserializeAttachment() as Listener
    const named: { platform: string; native_id: string; meeting_id?: number }[] = []
    const ids = new Set(listener.meetings)
    for (const m of ask.meetings as { platform?: unknown; native_id?: unknown; meeting_id?: unknown }[]) {
      if (typeof m?.platform !== "string" || typeof m.native_id !== "string") return refuse(invalid)
      const found = m.meeting_id === undefined ? this.latest(m.platform, m.native_id) : this.get(Number(m.meeting_id))
      if (!found || found.platform !== m.platform || found.native_meeting_id !== m.native_id) continue
      if (ask.action === "subscribe") ids.add(found.id)
      else ids.delete(found.id)
      named.push({ platform: m.platform, native_id: m.native_id, ...(m.meeting_id === undefined ? {} : { meeting_id: found.id }) })
    }
    ws.serializeAttachment({
      meetings: [...ids], accountStatus: listener.accountStatus && ask.account_status !== false,
    } satisfies Listener)
    ws.send(JSON.stringify({ type: `${ask.action}d`, meetings: named }))
  }

  override webSocketClose(ws: WebSocket, code: number): void {
    // 1005 and 1006 say that no code came; they can't be sent back.
    ws.close(code === 1005 || code === 1006 ? 1000 : code)
  }

  /** Send live frames to whoever follows the meeting. */
  tell(meetingId: number, frames: object[]): void {
    this.send(frames, (l) => l.meetings.includes(meetingId))
  }

  private tellStatus(m: Meeting): void {
    const frame = {
      type: "meeting.status", meeting: { id: m.id, platform: m.platform, native_id: m.native_meeting_id },
      payload: { status: m.status }, user_id: m.user_id, ts: m.updated_at,
    }
    this.send([frame], (l) => l.accountStatus || l.meetings.includes(m.id))
  }

  private send(frames: object[], wants: (listener: Listener) => boolean): void {
    for (const ws of this.ctx.getWebSockets()) {
      if (!wants(ws.deserializeAttachment() as Listener)) continue
      try {
        for (const frame of frames) ws.send(JSON.stringify(frame))
      } catch { /* it is closing; its close event follows */ }
    }
  }
}

const meeting = (row: Row): Meeting => ({ ...row, data: JSON.parse(row.data) as MeetingData })
