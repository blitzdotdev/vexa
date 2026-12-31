import type { BotDoor } from "./door"
import type { MeetingBot } from "./meeting-bot"
import type { Meetings } from "./meetings"

export interface Env {
  MEETINGS: DurableObjectNamespace<Meetings>
  MEETING_BOT: DurableObjectNamespace<MeetingBot>
  RECORDINGS: R2Bucket
  AI: Ai
  API_KEY?: string
  RECORDING_ENABLED?: string
  MAX_BOTS?: string
  BOT_INSTANCE?: string
  BOT_HIDE_AUTOMATION?: string
  SPEECH_MODEL?: string
  VOICE_MODEL?: string
  AGENT_SOCKET_URL?: string
  /** Set both to use an OpenAI-compatible speech service of your own in place of Workers AI. */
  TRANSCRIPTION_SERVICE_URL?: string
  TRANSCRIPTION_SERVICE_TOKEN?: string
}

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: { BotDoor: typeof BotDoor }
    }
  }
}

export type Platform = "google_meet" | "teams" | "zoom" | "jitsi"

/** api.v1 MeetingStatus, the ones that occur here. */
export type Status =
  | "requested" | "joining" | "awaiting_admission" | "needs_human_help" | "active" | "stopping" | "completed" | "failed"

export const isOver = (status: string): boolean => status === "completed" || status === "failed"

/** What a meeting row carries besides its own columns (api.v1 `data`). */
export interface MeetingData {
  bot_name?: string
  transcribe_enabled?: boolean
  recording_enabled?: boolean
  voice_agent_enabled?: boolean
  chat_notice_first?: boolean
  fast_transcription?: boolean
  /** Why it ended, in words, and how the bot's process ended. */
  reason?: string
  exit_code?: number
  recording?: Recording | null
  /** Where the picture of a bot that didn't get in can be read. */
  join_screenshot?: string | null
  /** What was said and recorded is deleted, or being deleted. */
  artifact_deletion?: { state: "pending" } | { state: "completed"; completed_at: string }
}

export interface Recording {
  format: string
  chunks: number
  bytes: number
  /** The first chunk of each file: a recorder that had to start again begins a new one. */
  parts: number[]
  /** What is missing, in ms from the start. */
  gaps: { start_ms: number; end_ms: number; reason: string }[]
  /** The bot said that this is all. */
  complete: boolean
  created_at: string
}

/** api.v1 MeetingResponse. */
export interface Meeting {
  id: number
  user_id: number
  platform: Platform
  native_meeting_id: string
  constructed_meeting_url: string
  status: Status
  bot_container_id: string | null
  start_time: string | null
  end_time: string | null
  completion_reason: string | null
  failure_stage: string | null
  data: MeetingData
  created_at: string
  updated_at: string
}

export type MeetingPatch =
  Partial<Pick<Meeting, "status" | "completion_reason" | "failure_stage" | "bot_container_id" | "data">>

/** transcript.v1 TranscriptSegment. `source: "chat"` is a line of the meeting's chat. */
export interface Segment {
  segment_id: string
  speaker: string
  speaker_key?: string
  text: string
  start: number
  end: number
  completed: boolean
  language?: string | null
  source?: string
  absolute_start_time?: string
  absolute_end_time?: string
  confidence?: number
  words?: { word: string; start: number; end: number; probability?: number }[]
}

/** A command for the bot (acts.v1). */
export type Act =
  | { action: "leave" }
  | { action: "chat_send"; text: string; id: string }
  | { action: "speak"; text: string; voice?: string; id: string }
  | { action: "speak_stop" }
  | { action: "reconfigure"; language?: string | null; task?: string | null; allowedLanguages?: string[] }

/** What a refused request answers: Vexa's `{"detail": …}` with this status. */
export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly headers: Record<string, string> = {}) {
    super(message)
  }
}
