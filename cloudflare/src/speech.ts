/** Speech on Workers AI, behind the OpenAI audio API the bot speaks (transcription.v1, and /v1/audio/speech). */
import type { Env } from "./types"

interface WhisperAnswer {
  text?: string
  segments?: { start: number; end: number; text: string; words?: { word: string; start: number; end: number }[] }[]
  transcription_info?: { language?: string; language_probability?: number; duration?: number }
}

/** `POST /v1/audio/transcriptions`: one window of one speaker's sound, a few seconds. */
export async function transcribe(env: Env, form: FormData): Promise<Response> {
  const file = form.get("file")
  if (typeof file !== "object" || file === null) return Response.json({ detail: "file is needed" }, { status: 422 })
  const text = (name: string): string | undefined => {
    const value = form.get(name)
    return typeof value === "string" && value ? value : undefined
  }
  const input = {
    audio: Buffer.from(await (file as File).arrayBuffer()).toString("base64"),
    task: text("task") ?? "transcribe",
    language: text("language"),
    initial_prompt: text("prompt"),
    // As Vexa's own speech service: silence cut away first, and no window led on by the one before.
    vad_filter: true,
    condition_on_previous_text: false,
  }
  let answer: WhisperAnswer
  try {
    answer = await env.AI.run((env.SPEECH_MODEL || "@cf/openai/whisper-large-v3-turbo") as keyof AiModels, input as never) as WhisperAnswer
  } catch (e) {
    return speechError(e)
  }
  const info = answer.transcription_info ?? {}
  return Response.json({
    text: answer.text ?? "",
    segments: answer.segments ?? [],
    ...(info.language ? { language: info.language } : {}),
    ...(info.language_probability === undefined ? {} : { language_probability: info.language_probability }),
    ...(info.duration === undefined ? {} : { duration: info.duration }),
  })
}

const VOICES = ["amalthea", "andromeda", "apollo", "arcas", "aries", "asteria", "athena", "atlas", "aurora", "callista",
  "cora", "cordelia", "delia", "draco", "electra", "harmonia", "helena", "hera", "hermes", "hyperion", "iris", "janus",
  "juno", "jupiter", "luna", "mars", "minerva", "neptune", "odysseus", "ophelia", "orion", "orpheus", "pandora", "phoebe",
  "pluto", "saturn", "thalia", "theia", "vesta", "zeus"]

/** `POST /v1/audio/speech`: the bot plays the answer as 24 kHz mono 16-bit PCM. */
export async function speak(env: Env, ask: { input?: string; voice?: string }): Promise<Response> {
  if (!ask.input) return Response.json({ detail: "input is needed" }, { status: 422 })
  const input = {
    text: ask.input,
    speaker: ask.voice && VOICES.includes(ask.voice) ? ask.voice : "luna",
    encoding: "linear16", container: "none", sample_rate: 24000,
  }
  try {
    return await env.AI.run((env.VOICE_MODEL || "@cf/deepgram/aura-2-en") as keyof AiModels, input as never,
      { returnRawResponse: true }) as unknown as Response
  } catch (e) {
    return speechError(e)
  }
}

/**
 * Workers AI's errors in the words the bot acts on (transcription.v1, "The errors"): out of allowance ends it, too busy
 * holds it back for a while, sound it can't read makes it send WAV in place of FLAC, and anything else it tries again.
 */
function speechError(e: unknown): Response {
  const message = e instanceof Error ? e.message : String(e)
  console.error("Workers AI", message)
  if (/3036|daily free allocation/i.test(message)) return Response.json({ detail: message }, { status: 402 })
  if (/3040|3021|capacity|rate limit|too many requests|429/i.test(message)) {
    return Response.json({ detail: `overloaded: ${message}` }, { status: 503, headers: { "retry-after": "2" } })
  }
  if (/audio|decode|invalid data|format|5006/i.test(message)) {
    return Response.json({ detail: `invalid audio: ${message}` }, { status: 400 })
  }
  return Response.json({ detail: message }, { status: 500 })
}
