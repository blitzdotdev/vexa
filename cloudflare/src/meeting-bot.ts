/**
 * One meeting: its bot's container, its transcript and its agent link.
 *
 * The bot is Vexa's own image. What it says arrives through BotDoor (door.ts), which the container reaches under a
 * made-up host name; what we tell it goes to the Redis stand-in beside it (container/redis-shim.mjs).
 */
import { DurableObject } from "cloudflare:workers"
import { AgentLink, type SavedLink } from "./agent-link"
import { isOver, type Act, type Env, type Meeting, type MeetingPatch, type Segment, type Status } from "./types"

const CONTROL = "control.vexa.internal"
const SHIM_PORT = 7070
const SIGTERM = 15

const CHECK_EVERY_MS = 60_000
/** The bot leaves, flushes and reports in under 30 s; after this its container is stopped for it. */
const STOP_GRACE_MS = 45_000
/** While the container starts up, nothing in it hears a signal yet, so a bot is asked again until it has gone. */
const STOP_AGAIN_MS = 2_000
/** The container outlives this object leaving memory by this much. The check above comes long before. */
const CONTAINER_IDLE_MS = 30 * 60_000
/** Agents can still read the end of the meeting on their link for this long. */
const LINK_AFTER_END_MS = 60 * 60_000
const CHAT_UNCONFIRMED_MS = 60_000

export interface BotOptions {
  botName: string
  passcode?: string
  language?: string
  allowedLanguages?: string[]
  task?: string
  transcribe: boolean
  record: boolean
  voice: boolean
  chatNotice?: string
  chatStopWords?: string[]
  automaticLeave?: { waitingRoomTimeout?: number; noOneJoinedTimeout?: number; everyoneLeftTimeout?: number }
  maxActiveMs?: number
}

export interface ChatSend {
  status: "queued" | "posted" | "failed" | "unconfirmed"
  reason?: string
}

/** What this object keeps about its meeting, besides the transcript. */
interface State {
  meetingId: number
  /** The bot's session (lifecycle.v1 connection_id). */
  session: string
  stopAskedAt?: number
  overAt?: number
}

/** A lifecycle.v1 report, the fields we use. */
interface Report {
  connection_id: string
  status: "joining" | "awaiting_admission" | "active" | "needs_help" | "completed" | "failed"
  reason?: string
  completion_reason?: string
  failure_stage?: string
  exit_code?: number
}

/** One message of the bot's transcript stream (transcript.v1). */
type StreamMessage =
  | { type: "transcription"; segments: Segment[] }
  | { type: "transcript_retract"; segment_ids: string[] }
  | { type: "chat_send_result"; id: string; posted: boolean; reason?: string }
  | { type: "act_result"; action: string; outcome: string }
  | { type: "transcription_progress" }

const STATUS: Record<Report["status"], Status> = {
  joining: "joining", awaiting_admission: "awaiting_admission", active: "active", needs_help: "needs_human_help",
  completed: "completed", failed: "failed",
}

export class MeetingBot extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql
  private readonly meetings = this.env.MEETINGS.get(this.env.MEETINGS.idFromName("all"))
  private link?: Promise<AgentLink>

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS segments (
      id TEXT PRIMARY KEY, seq INTEGER NOT NULL, speaker_key TEXT NOT NULL, start REAL NOT NULL,
      completed INTEGER NOT NULL, json TEXT NOT NULL)`)
    this.sql.exec("CREATE TABLE IF NOT EXISTS chat_sends (id TEXT PRIMARY KEY, status TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL)")
    // The timeout is this instance's own: one that comes back to a running container has to set it again.
    const container = ctx.container
    if (container?.running) ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(CONTAINER_IDLE_MS))
  }

  private get state(): State | undefined {
    return this.ctx.storage.kv.get<State>("state")
  }

  private set state(state: State) {
    this.ctx.storage.kv.put("state", state)
  }

  // ── the bot's life ──

  async start(meeting: Meeting, options: BotOptions): Promise<void> {
    const session = crypto.randomUUID()
    this.state = { meetingId: meeting.id, session }
    await this.ctx.storage.setAlarm(Date.now() + CHECK_EVERY_MS)
    const container = this.ctx.container
    if (!container) throw new Error("no container is configured for MeetingBot")
    try {
      await container.interceptOutboundHttp(CONTROL, this.ctx.exports.BotDoor({ props: { bot: this.ctx.id.toString(), meetingId: meeting.id } }))
      container.start({
        image: container.images.bot,
        instance: (this.env.BOT_INSTANCE || "standard-3") as "standard-3",
        enableInternet: true,
        env: this.botEnvironment(meeting, options, session),
      })
    } catch (e) {
      await this.ended(`the bot's container did not start: ${String(e)}`)
      return
    }
    this.ctx.waitUntil(container.monitor().then(
      () => this.ended("the bot's container ended without a report"),
      (e: unknown) => this.ended(`the bot's container failed: ${String(e)}`),
    ))
    await container.setInactivityTimeout(CONTAINER_IDLE_MS)
  }

  /** The bot's whole configuration (invocation.v1). Every address in it is BotDoor's, so it holds no secret of ours. */
  private botEnvironment(meeting: Meeting, o: BotOptions, session: string): Record<string, string> {
    const door = `http://${CONTROL}`
    const invocation = {
      platform: meeting.platform,
      meetingUrl: meeting.constructed_meeting_url,
      nativeMeetingId: meeting.native_meeting_id,
      meeting_id: meeting.id,
      connectionId: session,
      botName: o.botName,
      passcode: o.passcode,
      redisUrl: "redis://127.0.0.1:6379",
      meetingApiCallbackUrl: `${door}/bots/internal/callback/lifecycle`,
      recordingUploadUrl: `${door}/internal/recordings/upload`,
      transcribeEnabled: o.transcribe,
      transcriptionServiceUrl: this.env.TRANSCRIPTION_SERVICE_URL || door,
      transcriptionServiceToken: this.env.TRANSCRIPTION_SERVICE_URL ? this.env.TRANSCRIPTION_SERVICE_TOKEN : undefined,
      language: o.language,
      allowedLanguages: o.allowedLanguages,
      task: o.task,
      recordingEnabled: o.record,
      // The raw copy of sound, captions and speaker events that Vexa keeps for debugging.
      captureSignalEnabled: false,
      voiceAgentEnabled: o.voice,
      chatNotice: o.chatNotice,
      chatStopWords: o.chatStopWords,
      // Teams and Zoom show the chat in a panel: a bot that can't open it leaves, rather than miss a stop word.
      chatReadFirst: o.chatStopWords && (meeting.platform === "teams" || meeting.platform === "zoom") ? true : undefined,
      automaticLeave: o.automaticLeave,
    }
    return {
      VEXA_BOT_CONFIG: JSON.stringify(invocation),
      CONTROL_URL: door,
      SHIM_PORT: String(SHIM_PORT),
      TTS_SERVICE_URL: door,
      ...(o.maxActiveMs ? { BOT_MAX_ACTIVE_MS: String(o.maxActiveMs) } : {}),
      ...(this.env.BOT_HIDE_AUTOMATION ? { BOT_HIDE_AUTOMATION: this.env.BOT_HIDE_AUTOMATION } : {}),
    }
  }

  /** Make the bot leave. It reports its end itself. */
  async stop(): Promise<void> {
    const state = this.state
    if (!state || state.overAt) return
    this.state = { ...state, stopAskedAt: state.stopAskedAt ?? Date.now() }
    if (!this.ctx.container?.running) return this.ended("the bot was not running")
    await this.askToLeave()
    await this.ctx.storage.setAlarm(Date.now() + STOP_AGAIN_MS)
  }

  /** By command, or by signal while the bot doesn't listen yet. It takes both more than once. */
  private async askToLeave(): Promise<void> {
    if (await this.command({ action: "leave" }) === 0 && this.ctx.container?.running) this.ctx.container.signal(SIGTERM)
  }

  /** The bot's own report of where it is. */
  async report(event: Report): Promise<void> {
    const state = this.state
    if (!state || event.connection_id !== state.session || !STATUS[event.status]) return
    // While it is asked to leave, only its end is news.
    if (state.stopAskedAt && !isOver(event.status)) return
    const patch: MeetingPatch = {
      status: STATUS[event.status],
      data: { ...(event.reason ? { reason: event.reason } : {}), ...(event.exit_code === undefined ? {} : { exit_code: event.exit_code }) },
    }
    if (isOver(event.status)) {
      patch.completion_reason = state.stopAskedAt ? "stopped" : event.completion_reason ?? null
      if (event.status === "failed") patch.failure_stage = event.failure_stage ?? null
    }
    await this.meetings.update(state.meetingId, patch)
    if (isOver(event.status)) await this.over()
    else if (event.status === "active") await this.tellAgents("The bot is in the meeting.")
    else if (event.status === "awaiting_admission") await this.tellAgents("The bot is waiting for somebody in the meeting to let it in.")
  }

  /** The container is gone. The bot's own report comes first and stands; without one, this is the end. */
  private async ended(reason: string): Promise<void> {
    const state = this.state
    if (!state || state.overAt) return
    const before = await this.meetings.get(state.meetingId)
    if (before && !isOver(before.status)) {
      const wasIn = before.start_time !== null
      await this.meetings.update(state.meetingId, {
        status: wasIn && state.stopAskedAt ? "completed" : "failed",
        completion_reason: state.stopAskedAt ? "stopped" : "join_failure",
        failure_stage: wasIn ? "active" : "joining",
        data: { reason },
      })
    }
    await this.over()
  }

  private async over(): Promise<void> {
    const state = this.state
    if (!state || state.overAt) return
    this.state = { ...state, overAt: Date.now() }
    await this.tellAgents("The meeting is over for the bot. /transcript has all of it; this link stops working in an hour.")
    // The container ends with the bot. The alarm stops one that doesn't, and later closes the link.
    await this.ctx.storage.setAlarm(Date.now() + STOP_GRACE_MS)
  }

  override async alarm(): Promise<void> {
    const state = this.state
    if (!state) return
    const running = this.ctx.container?.running ?? false
    if (!state.overAt) {
      if (!running) return this.ended("the bot's container ended without a report")
      if (state.stopAskedAt) {
        if (Date.now() - state.stopAskedAt >= STOP_GRACE_MS) {
          await this.ctx.container!.destroy()
          return this.ended("the bot did not leave in time and was stopped")
        }
        await this.askToLeave()
        await this.ctx.storage.setAlarm(Date.now() + STOP_AGAIN_MS)
        return
      }
      await this.resumeLink()
      await this.ctx.storage.setAlarm(Date.now() + CHECK_EVERY_MS)
      return
    }
    // The bot reports its end first and closes up after it: its container goes only when that has had its time.
    const endBy = state.overAt + STOP_GRACE_MS
    if (running && Date.now() < endBy) {
      await this.ctx.storage.setAlarm(endBy)
      return
    }
    if (running) await this.ctx.container!.destroy()
    if (!this.ctx.storage.kv.get("link")) return
    const closeAt = state.overAt + LINK_AFTER_END_MS
    if (Date.now() < closeAt) {
      await this.resumeLink()
      await this.ctx.storage.setAlarm(Math.min(closeAt, Date.now() + CHECK_EVERY_MS))
      return
    }
    await this.closeLink()
  }

  // ── commands to the bot (acts.v1) ──

  /** How many bots heard it: 1, or 0 while the bot doesn't listen. */
  async command(act: Act): Promise<number> {
    const state = this.state
    if (!state || !this.ctx.container?.running) return 0
    try {
      const res = await this.ctx.container.getTcpPort(SHIM_PORT).fetch("http://shim/publish", {
        method: "POST",
        body: JSON.stringify({ channel: `bot_commands:meeting:${state.meetingId}`, message: JSON.stringify(act) }),
      })
      return res.ok ? (await res.json<{ receivers: number }>()).receivers : 0
    } catch (e) {
      console.warn("the bot does not take commands", String(e))
      return 0
    }
  }

  /** Write a line in the meeting's chat. The id tells later what became of it; null: the bot doesn't listen. */
  async chat(text: string): Promise<string | null> {
    const id = crypto.randomUUID().replaceAll("-", "")
    this.sql.exec("INSERT INTO chat_sends (id, status, at) VALUES (?, 'queued', ?)", id, Date.now())
    if (await this.command({ action: "chat_send", text, id }) > 0) return id
    this.sql.exec("DELETE FROM chat_sends WHERE id = ?", id)
    return null
  }

  chatSend(id: string): ChatSend | null {
    const row = this.sql.exec<{ status: string; reason: string | null; at: number }>(
      "SELECT status, reason, at FROM chat_sends WHERE id = ?", id).toArray()[0]
    if (!row) return null
    if (row.status === "queued" && Date.now() - row.at >= CHAT_UNCONFIRMED_MS) return { status: "unconfirmed" }
    return { status: row.status as ChatSend["status"], ...(row.reason ? { reason: row.reason } : {}) }
  }

  // ── the transcript ──

  /** One entry of the bot's transcript stream. */
  async stream(message: StreamMessage): Promise<void> {
    if (message.type === "transcription") await this.take(message.segments)
    else if (message.type === "transcript_retract") await this.retract(message.segment_ids)
    else if (message.type === "chat_send_result") {
      this.sql.exec("UPDATE chat_sends SET status = ?, reason = ? WHERE id = ? AND status = 'queued'",
        message.posted ? "posted" : "failed", message.posted ? null : message.reason ?? "unknown", message.id)
    } else if (message.type === "act_result") {
      console.warn("the bot can't do this", message.action, message.outcome)
    }
  }

  private async take(segments: Segment[]): Promise<void> {
    const lines: Segment[] = []
    const speakers = new Map<string, Segment[]>()
    for (const raw of segments) {
      const segment = withTimes(raw)
      const key = segment.speaker_key || segment.speaker
      const known = this.sql.exec<{ completed: number; seq: number }>(
        "SELECT completed, seq FROM segments WHERE id = ?", segment.segment_id).toArray()[0]
      // A late draft never takes back a finished line.
      if (known?.completed && !segment.completed) continue
      // `seq` orders the finished lines as they were finished: an agent goes on from the last one it read.
      const seq = !segment.completed ? 0 : known?.completed ? known.seq : this.lastSeq() + 1
      this.sql.exec(
        `INSERT INTO segments (id, seq, speaker_key, start, completed, json) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET seq = excluded.seq, speaker_key = excluded.speaker_key, start = excluded.start,
           completed = excluded.completed, json = excluded.json`,
        segment.segment_id, seq, key, segment.start, segment.completed ? 1 : 0, JSON.stringify(segment))
      const confirmed = speakers.get(key) ?? []
      if (segment.completed) confirmed.push(segment)
      speakers.set(key, confirmed)
      if (segment.completed && !known?.completed) lines.push(segment)
    }
    await this.tellListeners(speakers)
    for (const line of lines) await this.tellAgents(line.text, line)
  }

  private async retract(ids: string[]): Promise<void> {
    const speakers = new Map<string, Segment[]>()
    for (const id of ids) {
      const gone = this.sql.exec<{ speaker_key: string }>("DELETE FROM segments WHERE id = ? RETURNING speaker_key", id).toArray()[0]
      if (gone) speakers.set(gone.speaker_key, [])
    }
    await this.tellListeners(speakers, [{ type: "transcript_retract", meeting: { id: this.state?.meetingId }, segment_ids: ids }])
  }

  private lastSeq(): number {
    return this.sql.exec<{ last: number }>("SELECT COALESCE(MAX(seq), 0) AS last FROM segments").one().last
  }

  /** The live frame of each speaker (ws.v1 Transcript): what was finished just now, and all that is still a draft. */
  private async tellListeners(speakers: Map<string, Segment[]>, first: object[] = []): Promise<void> {
    const state = this.state
    if (!state || (speakers.size === 0 && first.length === 0)) return
    const frames = [...speakers].map(([key, confirmed]) => {
      const pending = this.sql.exec<{ json: string }>(
        "SELECT json FROM segments WHERE speaker_key = ? AND completed = 0 ORDER BY start", key).toArray().map(parse)
      const speaker = [...confirmed, ...pending][0]?.speaker ?? key
      return { type: "transcript", meeting: { id: state.meetingId }, speaker, confirmed, pending, ts: new Date().toISOString() }
    })
    await this.meetings.tell(state.meetingId, [...first, ...frames])
  }

  /** The whole transcript in the order it was said, drafts included. */
  transcript(): Segment[] {
    return this.sql.exec<{ json: string }>("SELECT json FROM segments ORDER BY start, id").toArray().map(parse)
  }

  /** The finished lines after number `after`, in the order they were finished. */
  lines(after: number, limit = 500): { n: number; segment: Segment }[] {
    return this.sql.exec<{ seq: number; json: string }>(
      "SELECT seq, json FROM segments WHERE completed = 1 AND seq > ? ORDER BY seq LIMIT ?", after, limit)
      .toArray().map((row) => ({ n: row.seq, segment: parse(row) }))
  }

  /** Forget everything this object holds of the meeting. */
  async erase(): Promise<void> {
    await this.closeLink()
    this.sql.exec("DELETE FROM segments")
    this.sql.exec("DELETE FROM chat_sends")
  }

  // ── the agent link ──

  /** The meeting's Agent Socket link: made on the first ask, the same one after that. */
  async agentLink(meeting: Meeting): Promise<string> {
    return (await this.connectLink(meeting)).url
  }

  private connectLink(meeting: Meeting): Promise<AgentLink> {
    this.link ??= AgentLink.open({
      relay: this.env.AGENT_SOCKET_URL || "https://agentsocket.dev",
      meeting,
      saved: this.ctx.storage.kv.get<SavedLink>("link"),
      save: (link) => this.ctx.storage.kv.put("link", link),
      bot: {
        status: async () => this.meetings.get(meeting.id),
        lines: (after) => this.lines(after),
        chat: (text) => this.chat(text),
        chatSend: (id) => this.chatSend(id),
        speak: (text) => this.command({ action: "speak", text, id: crypto.randomUUID() }),
        leave: async () => {
          if (!this.state?.stopAskedAt) await this.meetings.update(meeting.id, { status: "stopping" })
          await this.stop()
        },
      },
    }).catch((e: unknown) => {
      this.link = undefined
      throw e
    })
    return this.link
  }

  /** Take the link up again when this object came back to memory without its connection. */
  private async resumeLink(): Promise<void> {
    const state = this.state
    if (this.link || !state || !this.ctx.storage.kv.get("link")) return
    const meeting = await this.meetings.get(state.meetingId)
    if (meeting) await this.connectLink(meeting).catch((e: unknown) => console.warn("the agent link is not back yet", String(e)))
  }

  private async tellAgents(text: string, line?: Segment): Promise<void> {
    if (!this.ctx.storage.kv.get("link")) return
    await this.resumeLink()
    const link = await this.link?.catch(() => undefined)
    link?.say(text, line)
  }

  private async closeLink(): Promise<void> {
    await this.resumeLink()
    const link = await this.link?.catch(() => undefined)
    link?.close()
    this.link = undefined
    this.ctx.storage.kv.delete("link")
  }
}

const parse = (row: { json: string }): Segment => JSON.parse(row.json) as Segment

/** Live segments carry epoch seconds: say them as times too, as Vexa's transcript answers do. */
function withTimes(s: Segment): Segment {
  const time = (seconds: number): string | undefined => seconds >= 1e9 ? new Date(seconds * 1000).toISOString() : undefined
  return {
    ...s,
    language: s.language ?? null,
    absolute_start_time: s.absolute_start_time ?? time(s.start),
    absolute_end_time: s.absolute_end_time ?? time(s.end),
  }
}
