/**
 * One meeting: its bot's container, its transcript and its agent link.
 *
 * The bot is Vexa's own image. What it says arrives through BotDoor (door.ts), which the container reaches under a
 * made-up host name; what we tell it goes to the Redis stand-in beside it (container/redis-shim.mjs).
 */
import { DurableObject } from "cloudflare:workers"
import { AgentLink, endLink, type SavedLink } from "./agent-link"
import { clear, meetingPrefix } from "./recordings"
import { isOver, type Act, type Env, type Meeting, type MeetingPatch, type Recording, type Segment, type Status } from "./types"

const CONTROL = "control.vexa.internal"
const SHIM_PORT = 7070
const SIGTERM = 15

const CHECK_EVERY_MS = 60_000
/** What a bot told to leave may take: the last words from the speech service, the last chunk, leaving (Vexa's bound). */
const LEAVE_MS = 125_000
/** After a signal the bot ends itself within 28 s; after this its container is stopped for it. */
const SIGNAL_GRACE_MS = 45_000
/** While the container starts up, nothing in it hears a command or a signal: a bot is asked again until it does. */
const ASK_AGAIN_MS = 2_000
/** A bot that has said nothing for this long after its start never will. */
const FIRST_REPORT_MS = 10 * 60_000
/** The bot leaves by itself after this long in the meeting, unless the request says otherwise. */
const MAX_ACTIVE_MS = 4 * 60 * 60_000
/** How far past all of its own limits a bot is stopped from here. */
const DEADLINE_MARGIN_MS = 60 * 60_000
/** The container outlives this object leaving memory by this much. The check above comes long before. */
const CONTAINER_IDLE_MS = 30 * 60_000
/** Agents can still read the end of the meeting on their link for this long. */
const LINK_AFTER_END_MS = 60 * 60_000
/** The relay lets a session go by itself after this long. Until then a link it wasn't told to end is ended again. */
const LINK_HELD_MS = 24 * 60 * 60_000
/** How soon a deletion looks again for what came late, and for a relay that couldn't be reached. */
const ERASE_AGAIN_MS = 20_000
const CHAT_UNCONFIRMED_MS = 60_000

export interface BotOptions {
  botName: string
  passcode?: string
  language?: string
  allowedLanguages?: string[]
  task?: string
  transcribe: boolean
  /** Take the first transcription of each stretch of speech, without the second one that corrects it in its context. */
  fast: boolean
  record: boolean
  voice: boolean
  chatNotice?: string
  /** Nothing is kept before the notice is in the chat, and a bot that can't post it leaves. Else it starts at once, and stays. */
  chatNoticeFirst: boolean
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
  startedAt: number
  /** The bot has reported at least once. */
  reported?: boolean
  /** The bot has been in the meeting. */
  wasIn?: boolean
  /** A bot still there at this time is stopped, whatever it says. */
  deadline: number
  stop?: {
    at: number
    /** Why we end it, when nobody asked for it. */
    because?: string
    /** The bot took the command, and leaves in its own time. */
    heard?: boolean
    signalledAt?: number
  }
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
  /** Agents waiting for the next line. */
  private readonly waiting = new Set<() => void>()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS segments (
      id TEXT PRIMARY KEY, seq INTEGER NOT NULL, speaker_key TEXT NOT NULL, start REAL NOT NULL,
      completed INTEGER NOT NULL, json TEXT NOT NULL)`)
    this.sql.exec("CREATE TABLE IF NOT EXISTS chunks (seq INTEGER PRIMARY KEY, bytes INTEGER NOT NULL)")
    this.sql.exec("CREATE TABLE IF NOT EXISTS chat_sends (id TEXT PRIMARY KEY, status TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL)")
    // The timeout is this instance's own: one that comes back to a running container has to set it again. After a deploy
    // the container's requests also go to this version from here on.
    const container = ctx.container
    const state = this.state
    if (container?.running && state) {
      ctx.blockConcurrencyWhile(async () => {
        // An error here would keep this object from running at all, and then nothing could stop the container.
        const warn = (e: unknown): void => console.error("the running container was not taken up again", String(e))
        await container.setInactivityTimeout(CONTAINER_IDLE_MS).catch(warn)
        await this.openDoor(container, state.meetingId).catch(warn)
      })
    }
  }

  private openDoor(container: Container, meetingId: number): Promise<void> {
    return container.interceptOutboundHttp(CONTROL, this.ctx.exports.BotDoor({ props: { bot: this.ctx.id.toString(), meetingId } }))
  }

  private get state(): State | undefined {
    return this.ctx.storage.kv.get<State>("state")
  }

  private set state(state: State) {
    this.ctx.storage.kv.put("state", state)
  }

  // ── the bot's life ──

  async start(meeting: Meeting, options: BotOptions): Promise<void> {
    if (this.state || this.ctx.storage.kv.get("cancelled")) return
    const session = crypto.randomUUID()
    const { waitingRoomTimeout = 0, noOneJoinedTimeout = 0, everyoneLeftTimeout = 0 } = options.automaticLeave ?? {}
    // The bot stays a minute longer than its longest wait, even when that is more than its maximum.
    const active = Math.max(options.maxActiveMs ?? MAX_ACTIVE_MS, noOneJoinedTimeout + 60_000, everyoneLeftTimeout + 60_000)
    const now = Date.now()
    this.state = { meetingId: meeting.id, session, startedAt: now, deadline: now + waitingRoomTimeout + active + DEADLINE_MARGIN_MS }
    await this.ctx.storage.setAlarm(Date.now() + CHECK_EVERY_MS)
    const container = this.ctx.container
    if (!container) throw new Error("no container is configured for MeetingBot")
    try {
      await this.openDoor(container, meeting.id)
      // Somebody may have stopped the bot meanwhile.
      if (this.state?.stop) return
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
      chatNoticeFirst: o.chatNoticeFirst || undefined,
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
      ...(o.fast ? { BOT_TRANSCRIPTION_LATENCY: "low", BOT_TRANSCRIPT_RECONFIRM_SEC: "0" } : {}),
      ...(o.maxActiveMs ? { BOT_MAX_ACTIVE_MS: String(o.maxActiveMs) } : {}),
      ...(this.env.BOT_HIDE_AUTOMATION ? { BOT_HIDE_AUTOMATION: this.env.BOT_HIDE_AUTOMATION } : {}),
    }
  }

  /** Make the bot leave; it reports its end itself. False: there is no bot here, and there won't be one. */
  async stop(because?: string): Promise<boolean> {
    const state = this.state
    if (!state) {
      this.ctx.storage.kv.put("cancelled", true)
      return false
    }
    if (state.overAt) return true
    if (!state.stop) this.state = { ...state, stop: { at: Date.now(), because } }
    if (this.ctx.container?.running) await this.pressToLeave()
    else await this.ended("the bot was not running")
    return true
  }

  /**
   * One step of making the bot leave, until it is gone. A bot that took the command needs its time: it waits for the
   * last words and uploads what is left. One that isn't in the meeting yet gets a signal, and so does one that is
   * overdue. One that was in the meeting and doesn't listen is only asked again: it is starting to listen, or it is
   * leaving by itself already.
   */
  private async pressToLeave(): Promise<void> {
    const container = this.ctx.container!
    const heard = this.state?.stop?.heard || await this.command({ action: "leave" }) > 0
    // The bot may have gone while it was asked.
    const state = this.state
    if (!state?.stop || state.overAt) return
    const now = Date.now()
    const stop = { ...state.stop }
    if (heard && !stop.heard) {
      stop.heard = true
      stop.signalledAt = undefined
    }
    if (stop.signalledAt && now - stop.signalledAt >= SIGNAL_GRACE_MS) {
      await container.destroy()
      return this.ended("the bot did not leave in time and was stopped")
    }
    if ((!stop.heard && !state.wasIn) || now - stop.at >= LEAVE_MS) {
      if (container.running) container.signal(SIGTERM)
      stop.signalledAt ??= now
    }
    this.state = { ...state, stop }
    await this.ctx.storage.setAlarm(now + (stop.heard && !stop.signalledAt ? Math.max(stop.at + LEAVE_MS - now, ASK_AGAIN_MS) : ASK_AGAIN_MS))
  }

  /** How the end of a bot we made leave is put (api.v1 completion_reason). */
  private stopReason(state: State): string | undefined {
    if (!state.stop) return undefined
    return !state.stop.because ? "stopped" : state.reported ? "max_bot_time_exceeded" : "join_failure"
  }

  /** The bot's own report of where it is. */
  async report(event: Report): Promise<void> {
    const state = this.state
    if (!state || event.connection_id !== state.session || !STATUS[event.status]) return
    this.state = { ...state, reported: true, wasIn: state.wasIn || event.status === "active" }
    // While it is asked to leave, only its end is news.
    if (state.stop && !isOver(event.status)) return
    const reason = state.stop?.because ?? event.reason
    const patch: MeetingPatch = {
      status: STATUS[event.status],
      data: { ...(reason ? { reason } : {}), ...(event.exit_code === undefined ? {} : { exit_code: event.exit_code }) },
    }
    if (isOver(event.status)) {
      patch.completion_reason = this.stopReason(state) ?? event.completion_reason ?? null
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
        status: wasIn && state.stop ? "completed" : "failed",
        completion_reason: this.stopReason(state) ?? "join_failure",
        failure_stage: wasIn ? "active" : "joining",
        data: { reason: state.stop?.because ?? reason },
      })
    }
    await this.over()
  }

  private async over(): Promise<void> {
    const state = this.state
    if (!state || state.overAt) return
    this.state = { ...state, overAt: Date.now() }
    this.wake()
    await this.tellAgents("The meeting is over for the bot. /transcript has all of it; this link stops working in an hour.")
    // The container ends with the bot. The alarm stops one that doesn't, and later closes the link.
    await this.ctx.storage.setAlarm(Date.now() + SIGNAL_GRACE_MS)
  }

  /** Cloudflare gives up an alarm that keeps failing, and then nothing would stop a bot or end a deletion: so it never fails. */
  override async alarm(): Promise<void> {
    const erased = this.ctx.storage.kv.get<number>("erased")
    try {
      if (erased === undefined) await this.lookAfter()
      else if (!await this.eraseOutside(erased)) await this.ctx.storage.setAlarm(Date.now() + ERASE_AGAIN_MS)
    } catch (e) {
      console.error("the meeting's alarm failed and comes again", String(e))
      await this.ctx.storage.setAlarm(Date.now() + (erased === undefined ? CHECK_EVERY_MS : ERASE_AGAIN_MS))
    }
  }

  /** See to it that the bot ends, then its container, then the link. */
  private async lookAfter(): Promise<void> {
    const state = this.state
    if (!state) return
    const running = this.ctx.container?.running ?? false
    if (!state.overAt) {
      if (!running) return this.ended("the bot's container ended without a report")
      if (state.stop) return this.pressToLeave()
      if (!state.reported && Date.now() - state.startedAt >= FIRST_REPORT_MS) {
        await this.stop("the bot never reported after its start")
        return
      }
      if (Date.now() >= state.deadline) {
        await this.stop("the bot stayed past its longest time")
        return
      }
      await this.resumeLink()
      await this.ctx.storage.setAlarm(Date.now() + CHECK_EVERY_MS)
      return
    }
    // The bot reports its end first and closes up after it: its container goes only when that has had its time.
    const endBy = state.overAt + SIGNAL_GRACE_MS
    if (running && Date.now() < endBy) {
      await this.ctx.storage.setAlarm(endBy)
      return
    }
    if (running) await this.ctx.container!.destroy()
    if (!this.ctx.storage.kv.get("link")) return
    const closeAt = state.overAt + LINK_AFTER_END_MS
    if (Date.now() >= closeAt) {
      if (!await this.closeLink()) await this.ctx.storage.setAlarm(Date.now() + CHECK_EVERY_MS)
      return
    }
    await this.resumeLink()
    await this.ctx.storage.setAlarm(Math.min(closeAt, Date.now() + CHECK_EVERY_MS))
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
    if (this.erased) return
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
      const seq = !segment.completed ? 0 : known?.completed ? known.seq : this.nextSeq()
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
    if (lines.length) this.wake()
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

  /** A number is never given twice, also when its line was taken back: an agent has read past it. */
  private nextSeq(): number {
    const next = (this.ctx.storage.kv.get<number>("seq") ?? 0) + 1
    this.ctx.storage.kv.put("seq", next)
    return next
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

  /** Until the next line is finished or the meeting is over for the bot, at most `ms`. */
  private nextLine(ms: number): Promise<void> {
    if (this.state?.overAt) return Promise.resolve()
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.waiting.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.waiting.add(done)
    })
  }

  private wake(): void {
    for (const done of [...this.waiting]) done()
  }

  // ── the recording ──

  /** One chunk is stored. False: the meeting was deleted meanwhile, so the chunk has to go again. */
  async recorded(meetingId: number, chunk: { seq: number; bytes: number; format: string; final: boolean; parts?: number[]; gaps?: Recording["gaps"] }): Promise<boolean> {
    if (this.erased) return false
    // A chunk sent again takes the place of the first. The last one can be empty: it only says that this is all.
    if (chunk.bytes > 0) this.sql.exec("INSERT OR REPLACE INTO chunks (seq, bytes) VALUES (?, ?)", chunk.seq, chunk.bytes)
    const before = this.ctx.storage.kv.get<Recording>("recording")
    const recording: Recording = {
      format: chunk.format,
      ...this.sql.exec<{ chunks: number; bytes: number }>("SELECT COUNT(*) AS chunks, COALESCE(SUM(bytes), 0) AS bytes FROM chunks").one(),
      // Each upload tells all of them so far. A chunk sent again late knows of fewer.
      parts: longer(before?.parts ?? [0], chunk.parts),
      gaps: longer(before?.gaps ?? [], chunk.gaps),
      complete: (before?.complete ?? false) || chunk.final,
      created_at: before?.created_at ?? new Date().toISOString(),
    }
    this.ctx.storage.kv.put("recording", recording)
    await this.meetings.update(meetingId, { data: { recording } })
    return !this.erased
  }

  // ── deleting ──

  /** From then on this object takes nothing more from the bot. */
  get erased(): boolean {
    return this.ctx.storage.kv.get<number>("erased") !== undefined
  }

  /** Delete everything there is of the meeting, for good. */
  async erase(meetingId: number): Promise<void> {
    this.ctx.storage.kv.put("erased", meetingId)
    // Again a little later, in any case: when something here fails, and for a file that comes after we looked.
    await this.ctx.storage.setAlarm(Date.now() + ERASE_AGAIN_MS)
    this.sql.exec("DELETE FROM segments")
    this.sql.exec("DELETE FROM chat_sends")
    this.sql.exec("DELETE FROM chunks")
    this.ctx.storage.kv.delete("recording")
    await this.eraseOutside(meetingId).catch((e: unknown) => console.error("the deletion goes on later", String(e)))
  }

  /** What isn't in this object: the bot, the meeting's files, and what the relay holds. False: the relay isn't reached yet. */
  private async eraseOutside(meetingId: number): Promise<boolean> {
    if (!(await this.meetings.get(meetingId))?.data.artifact_deletion) {
      await this.meetings.update(meetingId, { data: { recording: null, join_screenshot: null, artifact_deletion: { state: "pending" } } })
    }
    if (this.ctx.container?.running) await this.ctx.container.destroy()
    await clear(this.env, meetingPrefix(meetingId))
    if (!await this.closeLink()) return false
    if ((await this.meetings.get(meetingId))?.data.artifact_deletion?.state === "pending") {
      await this.meetings.update(meetingId, { data: { artifact_deletion: { state: "completed", completed_at: new Date().toISOString() } } })
    }
    return true
  }

  // ── the agent link ──

  /** The meeting's Agent Socket link: made on the first ask, the same one after that. */
  async agentLink(meeting: Meeting): Promise<string> {
    return (await this.connectLink(meeting)).url
  }

  private get relay(): string {
    return this.env.AGENT_SOCKET_URL || "https://agentsocket.dev"
  }

  /** When we began to close the link. It doesn't open again. */
  private get closingSince(): number | undefined {
    return this.ctx.storage.kv.get<number>("closing")
  }

  private async connectLink(meeting: Meeting): Promise<AgentLink> {
    if (this.closingSince) throw new Error("the link is closed")
    this.link ??= AgentLink.open({
      relay: this.relay,
      meeting,
      saved: this.ctx.storage.kv.get<SavedLink>("link"),
      save: (link) => this.ctx.storage.kv.put("link", link),
      bot: {
        status: async () => this.meetings.get(meeting.id),
        lines: (after) => this.lines(after),
        lastLine: () => this.ctx.storage.kv.get<number>("seq") ?? 0,
        nextLine: (ms) => this.nextLine(ms),
        chat: (text) => this.chat(text),
        chatSend: (id) => this.chatSend(id),
        speak: (text) => this.command({ action: "speak", text, id: crypto.randomUUID() }),
        leave: async () => {
          if (!this.state?.stop) await this.meetings.update(meeting.id, { status: "stopping" })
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
    if (this.link || !state || this.closingSince || !this.ctx.storage.kv.get("link")) return
    const meeting = await this.meetings.get(state.meetingId)
    if (meeting) await this.connectLink(meeting).catch((e: unknown) => console.warn("the agent link is not back yet", String(e)))
  }

  private async tellAgents(text: string, line?: Segment): Promise<void> {
    if (this.closingSince || !this.ctx.storage.kv.get("link")) return
    await this.resumeLink()
    const link = await this.link?.catch(() => undefined)
    link?.say(text, line)
  }

  /** End the link. The relay holds what was said until it knows, so false means: try again. */
  private async closeLink(): Promise<boolean> {
    const since = this.closingSince ?? Date.now()
    this.ctx.storage.kv.put("closing", since)
    const link = await this.link?.catch(() => undefined)
    link?.close()
    this.link = undefined
    const saved = this.ctx.storage.kv.get<SavedLink>("link")
    if (saved && !await endLink(this.relay, saved) && Date.now() - since < LINK_HELD_MS) return false
    this.ctx.storage.kv.delete("link")
    return true
  }
}

const longer = <T>(known: T[], told: T[] | undefined): T[] => told && told.length >= known.length ? told : known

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
