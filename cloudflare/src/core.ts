/** What can be done with a meeting. Both APIs (index.ts) call these and nothing else. */
import type { BotOptions, ChatSend } from "./meeting-bot"
import { recordingPrefix, screenshotKey } from "./door"
import { meetingTarget } from "./meeting-url"
import { HttpError, isOver, type Env, type Meeting, type Recording, type Segment } from "./types"

/** The body of `POST /bots` (api.v1 MeetingCreate), the fields that work here. */
export interface BotRequest {
  platform?: string | null
  native_meeting_id?: string | null
  meeting_url?: string | null
  passcode?: string | null
  bot_name?: string | null
  language?: string | null
  allowed_languages?: string[] | null
  task?: string | null
  recording_enabled?: boolean | null
  transcribe_enabled?: boolean | null
  voice_agent_enabled?: boolean | null
  chat_notice?: string | null
  chat_notice_first?: boolean | null
  chat_stop_words?: string[] | null
  automatic_leave?: Record<string, number | null> | null
}

const FIELDS = new Set(["platform", "native_meeting_id", "meeting_url", "passcode", "bot_name", "language",
  "allowed_languages", "task", "recording_enabled", "transcribe_enabled", "voice_agent_enabled", "chat_notice", "chat_notice_first",
  "chat_stop_words", "automatic_leave"])

export const meetings = (env: Env) => env.MEETINGS.get(env.MEETINGS.idFromName("all"))
const bot = (env: Env, meetingId: number) => env.MEETING_BOT.get(env.MEETING_BOT.idFromName(String(meetingId)))

/** Send a bot to a meeting. `running` says that one is there already. */
export async function sendBot(env: Env, ask: BotRequest): Promise<{ meeting: Meeting; running: boolean }> {
  // A setting we would ignore could be one that matters to the people in the meeting.
  const unknown = Object.keys(ask).filter((k) => !FIELDS.has(k) && ask[k as keyof BotRequest] != null)
  if (unknown.length) throw new HttpError(422, `not supported here: ${unknown.join(", ")}`)
  const target = meetingTarget(ask)
  const options = botOptions(env, ask, target.passcode)
  const limit = Number(env.MAX_BOTS) || 5
  const { created, running } = await meetings(env).create({
    platform: target.platform, nativeId: target.nativeId, url: target.url,
    data: {
      bot_name: options.botName, transcribe_enabled: options.transcribe, recording_enabled: options.record,
      voice_agent_enabled: options.voice, ...(options.chatNoticeFirst ? { chat_notice_first: true } : {}),
    },
  }, limit)
  if (running) return { meeting: running, running: true }
  if (!created) throw new HttpError(429, `Bot concurrency limit reached: ${limit} bots are running (MAX_BOTS)`)
  try {
    await bot(env, created.id).start(created, options)
  } catch (e) {
    await stopBot(env, created)
    throw new HttpError(503, `the bot could not be started: ${String(e)}`)
  }
  const meeting = await meetingById(env, created.id)
  // Somebody who stopped it meanwhile knows; whoever sent it has to hear that it never went.
  if (meeting.status === "failed" && meeting.completion_reason !== "stopped") {
    throw new HttpError(503, `the bot could not be started: ${meeting.data.reason ?? "no reason given"} (meeting ${meeting.id})`)
  }
  return { meeting, running: false }
}

function botOptions(env: Env, ask: BotRequest, passcode?: string): BotOptions {
  const leave = ask.automatic_leave ?? {}
  const ms = (...names: string[]): number | undefined => {
    const value = names.map((n) => leave[n]).find((v) => v != null)
    if (value == null) return undefined
    if (!Number.isInteger(value) || value <= 0 || value > 86_400_000) {
      throw new HttpError(422, `automatic_leave.${names[0]} is a number of milliseconds, at most a day`)
    }
    return value
  }
  const words = (name: "chat_stop_words" | "allowed_languages", most: number): string[] | undefined => {
    const value = ask[name]
    if (value == null) return undefined
    if (!Array.isArray(value) || value.length > most || value.some((w) => typeof w !== "string" || !w.trim() || w.length > 64)) {
      throw new HttpError(422, `${name} is a list of at most ${most} words`)
    }
    return value.length ? value : undefined
  }
  const text = (name: "bot_name" | "language" | "task" | "chat_notice", most: number): string | undefined => {
    const value = ask[name]
    if (value == null || value === "") return undefined
    if (typeof value !== "string" || value.length > most) throw new HttpError(422, `${name} is a text of at most ${most} characters`)
    return value
  }
  const flag = (name: "transcribe_enabled" | "recording_enabled" | "voice_agent_enabled" | "chat_notice_first", fallback: boolean): boolean => {
    const value = ask[name] ?? fallback
    if (typeof value !== "boolean") throw new HttpError(422, `${name} is true or false`)
    return value
  }
  const task = text("task", 16)
  if (task && task !== "transcribe" && task !== "translate") throw new HttpError(422, "task is transcribe or translate")
  const chatNotice = text("chat_notice", 2000)
  if (ask.chat_notice_first && !chatNotice) throw new HttpError(422, "chat_notice_first needs a chat_notice")
  return {
    botName: text("bot_name", 100) ?? "Vexa",
    passcode,
    language: text("language", 16),
    allowedLanguages: words("allowed_languages", 20),
    task,
    transcribe: flag("transcribe_enabled", true),
    record: flag("recording_enabled", env.RECORDING_ENABLED === "true"),
    voice: flag("voice_agent_enabled", false),
    chatNotice,
    // Vexa's own default is false: the bot starts at once and stays when it can't post. Who asks for a notice means it.
    chatNoticeFirst: flag("chat_notice_first", chatNotice !== undefined),
    chatStopWords: words("chat_stop_words", 20),
    automaticLeave: {
      waitingRoomTimeout: ms("max_wait_for_admission", "waiting_room_timeout") ?? 300_000,
      noOneJoinedTimeout: ms("no_one_joined_timeout"),
      everyoneLeftTimeout: ms("max_time_left_alone", "everyone_left_timeout"),
    },
    maxActiveMs: ms("max_bot_time"),
  }
}

export async function stopBot(env: Env, meeting: Meeting): Promise<Meeting> {
  if (isOver(meeting.status)) return meeting
  if (meeting.status !== "stopping") await meetings(env).update(meeting.id, { status: "stopping" })
  if (!await bot(env, meeting.id).stop()) {
    await meetings(env).update(meeting.id, {
      status: "failed", completion_reason: "stopped", failure_stage: "requested", data: { reason: "the bot never started" },
    })
  }
  return meetingById(env, meeting.id)
}

export async function meetingById(env: Env, id: number): Promise<Meeting> {
  const meeting = Number.isSafeInteger(id) ? await meetings(env).get(id) : null
  if (!meeting) throw new HttpError(404, "Meeting not found")
  return meeting
}

/** The newest meeting on a link. */
export async function meetingOn(env: Env, platform: string, nativeId: string): Promise<Meeting> {
  const meeting = await meetings(env).latest(platform, nativeId)
  if (!meeting) throw new HttpError(404, `Meeting not found for platform ${platform} and ID ${nativeId}`)
  return meeting
}

export async function transcriptOf(env: Env, meeting: Meeting): Promise<Segment[]> {
  return bot(env, meeting.id).transcript()
}

/** Write a line in the meeting's chat; the id asks later what became of it (`chatSent`). */
export async function sendChat(env: Env, meeting: Meeting, text: unknown): Promise<string> {
  if (typeof text !== "string" || !text.trim() || text.length > 2000) throw new HttpError(422, "text is 1 to 2000 characters")
  inMeeting(meeting)
  const id = await bot(env, meeting.id).chat(text)
  if (!id) throw new HttpError(409, "no bot is listening in this meeting")
  return id
}

export async function chatSent(env: Env, meeting: Meeting, id: string): Promise<ChatSend> {
  const sent = await bot(env, meeting.id).chatSend(id)
  if (!sent) throw new HttpError(404, "no such chat message")
  return sent
}

export async function speakIn(env: Env, meeting: Meeting, text: unknown, voice?: unknown): Promise<void> {
  if (typeof text !== "string" || !text.trim() || text.length > 500) throw new HttpError(422, "text is 1 to 500 characters")
  withVoice(meeting)
  const said = await bot(env, meeting.id).command({
    action: "speak", text, id: crypto.randomUUID(), ...(typeof voice === "string" && voice ? { voice } : {}),
  })
  if (!said) throw new HttpError(409, "no bot is listening in this meeting")
}

export async function stopSpeaking(env: Env, meeting: Meeting): Promise<number> {
  withVoice(meeting)
  return bot(env, meeting.id).command({ action: "speak_stop" })
}

/** Change the language the bot transcribes in. */
export async function configure(env: Env, meeting: Meeting, ask: BotRequest): Promise<Record<string, unknown>> {
  inMeeting(meeting)
  const o = botOptions(env, { language: ask.language, task: ask.task, allowed_languages: ask.allowed_languages })
  const setting = { language: o.language ?? null, task: o.task ?? null, allowedLanguages: o.allowedLanguages ?? [] }
  if (!await bot(env, meeting.id).command({ action: "reconfigure", ...setting })) {
    throw new HttpError(409, "no bot is listening in this meeting")
  }
  return { language: setting.language, task: setting.task, allowed_languages: setting.allowedLanguages }
}

/** The meeting's Agent Socket link. */
export async function agentLink(env: Env, meeting: Meeting): Promise<string> {
  if (isOver(meeting.status)) throw new HttpError(409, "the meeting is over: read its transcript")
  try {
    return await bot(env, meeting.id).agentLink(meeting)
  } catch (e) {
    throw new HttpError(502, `the bot is on its way, but the Agent Socket relay gave no link (${String(e)}): ask again`)
  }
}

export function recordingOf(meeting: Meeting): Recording {
  const recording = meeting.data.recording
  if (!recording) throw new HttpError(404, "Recording not found")
  return recording
}

/**
 * One file of the recording: its chunks one after the other. There is one file, and one more each time the bot's
 * recorder had to start again.
 */
export function recordingSound(env: Env, meeting: Meeting, file: number): ReadableStream<Uint8Array> {
  const { parts } = recordingOf(meeting)
  const from = parts[file - 1]
  if (from === undefined) throw new HttpError(404, "No such media file")
  const to = parts[file] ?? Infinity
  const { readable, writable } = new IdentityTransformStream()
  void (async () => {
    try {
      for await (const key of keys(env, recordingPrefix(meeting.id))) {
        const seq = parseInt(key.slice(recordingPrefix(meeting.id).length), 10)
        if (seq < from || seq >= to) continue
        const chunk = await env.RECORDINGS.get(key)
        if (chunk) await chunk.body.pipeTo(writable, { preventClose: true })
      }
      await writable.close()
    } catch (e) {
      await writable.abort(e).catch(() => { /* the reader is gone */ })
    }
  })()
  return readable
}

export async function joinScreenshot(env: Env, meeting: Meeting): Promise<R2ObjectBody> {
  const picture = await env.RECORDINGS.get(screenshotKey(meeting.id))
  if (!picture) throw new HttpError(404, "there is no picture of this bot's join")
  return picture
}

/** Delete what was said and recorded. The meeting stays in the list, marked as erased. */
export async function eraseMeeting(env: Env, meeting: Meeting): Promise<Meeting> {
  if (!isOver(meeting.status)) throw new HttpError(409, "the bot is still in the meeting: stop it first")
  // The bot can still be sending its last words. First nothing more is taken, then what is there goes.
  await meetings(env).update(meeting.id, { data: { recording: null, join_screenshot: null, artifact_deletion: { state: "pending" } } })
  await bot(env, meeting.id).erase()
  for await (const key of keys(env, `meetings/${meeting.id}/`)) await env.RECORDINGS.delete(key)
  const after = await meetings(env).update(meeting.id, {
    data: { artifact_deletion: { state: "completed", completed_at: new Date().toISOString() } },
  })
  return after ?? meeting
}

async function* keys(env: Env, prefix: string): AsyncGenerator<string> {
  for (let cursor: string | undefined; ;) {
    const page = await env.RECORDINGS.list({ prefix, cursor })
    for (const object of page.objects) yield object.key
    if (!page.truncated) return
    cursor = page.cursor
  }
}

function inMeeting(meeting: Meeting): void {
  if (isOver(meeting.status)) throw new HttpError(404, "no bot is in this meeting")
  if (meeting.status !== "active") throw new HttpError(409, `the bot is not in the meeting (status '${meeting.status}')`)
}

function withVoice(meeting: Meeting): void {
  inMeeting(meeting)
  if (meeting.data.voice_agent_enabled !== true) {
    throw new HttpError(409, "this bot has no voice: send it with voice_agent_enabled: true")
  }
}
