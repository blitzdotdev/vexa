/**
 * What the bot's container reaches in place of Vexa's services: status reports, the transcript stream, recordings and
 * speech. Cloudflare hands it the container's requests to a made-up host name. It has no public address, and which
 * meeting a request is from comes with the connection, not from the request.
 */
import { WorkerEntrypoint } from "cloudflare:workers"
import { speak, transcribe } from "./speech"
import type { Env, Recording } from "./types"

export const recordingPrefix = (meetingId: number): string => `meetings/${meetingId}/audio/`
export const screenshotKey = (meetingId: number): string => `meetings/${meetingId}/join-failure.png`

export class BotDoor extends WorkerEntrypoint<Env, { bot: string; meetingId: number }> {
  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (request.method !== "POST") return Response.json({ detail: "Not Found" }, { status: 404 })
    switch (pathname) {
      case "/redis": return this.redis(await request.json())
      case "/bots/internal/callback/lifecycle":
        await this.bot().report(await request.json())
        return Response.json({ status: "processed" })
      case "/internal/recordings/upload": return this.recording(await request.formData())
      case "/internal/join-evidence/screenshot": return this.screenshot(await request.formData())
      case "/v1/audio/transcriptions": return transcribe(this.env, await request.formData())
      case "/v1/audio/speech": return speak(this.env, await request.json())
      default: return Response.json({ detail: "Not Found" }, { status: 404 })
    }
  }

  private bot() {
    return this.env.MEETING_BOT.get(this.env.MEETING_BOT.idFromString(this.ctx.props.bot))
  }

  /** From the Redis stand-in. The live channel repeats what the stream says; the meeting makes its own from that. */
  private async redis(entry: { op: string; stream?: string; fields?: Record<string, string> }): Promise<Response> {
    if (entry.op === "publish") return Response.json({ receivers: 0 })
    if (entry.op !== "xadd" || entry.stream !== "transcription_segments" || !entry.fields?.payload) {
      return Response.json({ detail: "not a stream of the bot" }, { status: 422 })
    }
    await this.bot().stream(JSON.parse(entry.fields.payload))
    return Response.json({ id: `${Date.now()}-0` })
  }

  /** One chunk of the recording. A chunk sent again takes the place of the first. */
  private async recording(form: FormData): Promise<Response> {
    const file = form.get("file")
    const metadata = form.get("metadata")
    const seq = Number(form.get("chunk_seq") ?? 0)
    if (!isFile(file) || !Number.isInteger(seq) || seq < 0) return Response.json({ detail: "file and chunk_seq are needed" }, { status: 422 })
    const told = metadata === null ? {} : JSON.parse(isFile(metadata) ? await metadata.text() : String(metadata)) as {
      format?: string
      parts?: { chunk_seq: number }[]
      gaps?: Recording["gaps"]
    }
    const format = /^[a-z0-9]{1,8}$/.exec(told.format ?? String(form.get("media_format") ?? "webm"))?.[0] ?? "webm"

    const { meetingId } = this.ctx.props
    // The last chunk can be empty: it only says that the recording is complete.
    if (file.size > 0) {
      await this.env.RECORDINGS.put(`${recordingPrefix(meetingId)}${String(seq).padStart(6, "0")}.${format}`, file.stream())
    }
    const meetings = this.env.MEETINGS.get(this.env.MEETINGS.idFromName("all"))
    const before = (await meetings.get(meetingId))?.data.recording
    const recording: Recording = {
      format,
      chunks: Math.max(before?.chunks ?? 0, file.size > 0 ? seq + 1 : seq),
      bytes: (before?.bytes ?? 0) + file.size,
      // Each upload tells all of them so far. A chunk sent again late knows of fewer.
      parts: longer(before?.parts ?? [0], told.parts?.map((p) => p.chunk_seq)),
      gaps: longer(before?.gaps ?? [], told.gaps),
      complete: (before?.complete ?? false) || form.get("is_final") === "true",
      created_at: before?.created_at ?? new Date().toISOString(),
    }
    await meetings.update(meetingId, { data: { recording } })
    return Response.json({ status: "ok", recording_id: meetingId })
  }

  /** The bot's screen when it didn't get in. */
  private async screenshot(form: FormData): Promise<Response> {
    const file = form.get("file")
    if (!isFile(file)) return Response.json({ detail: "file is needed" }, { status: 422 })
    const key = screenshotKey(this.ctx.props.meetingId)
    await this.env.RECORDINGS.put(key, file.stream(), { httpMetadata: { contentType: "image/png" } })
    const meetings = this.env.MEETINGS.get(this.env.MEETINGS.idFromName("all"))
    await meetings.update(this.ctx.props.meetingId, { data: { join_screenshot: `/meetings/${this.ctx.props.meetingId}/join-screenshot` } })
    return Response.json({ key })
  }
}

const longer = <T>(known: T[], told: T[] | undefined): T[] => told && told.length >= known.length ? told : known
const isFile = (part: unknown): part is File => typeof part === "object" && part !== null
