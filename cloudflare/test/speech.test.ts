import { expect, test } from "vitest"
import { speak, transcribe } from "../src/speech"
import type { Env } from "../src/types"
import { expectShape } from "./contracts"

const window = (fields: Record<string, string> = {}): FormData => {
  const form = new FormData()
  form.set("file", new File(["sound"], "audio.flac", { type: "audio/flac" }))
  for (const [name, value] of Object.entries(fields)) form.set(name, value)
  return form
}
const env = (run: (model: string, input: Record<string, unknown>) => unknown): Env => ({ AI: { run } }) as unknown as Env

test("a window goes to Whisper as base64, and the answer is the contract's", async () => {
  let asked: Record<string, unknown> = {}
  const res = await transcribe(env((_, input) => {
    asked = input
    return {
      text: "hi", word_count: 1, vtt: "", transcription_info: { language: "de", language_probability: 0.8, duration: 2 },
      segments: [{ start: 0, end: 1, text: "hi", temperature: 0, avg_logprob: -0.2, compression_ratio: 1, no_speech_prob: 0, words: [{ word: " hi", start: 0, end: 1 }] }],
    }
  }), window({ model: "whisper-1", language: "de", prompt: "before", task: "translate" }))
  expect(asked).toMatchObject({ audio: btoa("sound"), language: "de", initial_prompt: "before", task: "translate" })
  const answer = await res.json()
  expectShape("transcription.v1/transcription.schema.json", "Answer", answer)
  expect(answer).toMatchObject({ language: "de", duration: 2 })
})

test("silence is an answer, not an error", async () => {
  const res = await transcribe(env(() => ({ text: "" })), window())
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ text: "", segments: [] })
})

test.each([
  ["3036: You have used up your daily free allocation of 10,000 neurons", 402, null],
  ["3040: Capacity temporarily exceeded, please try again.", 503, "2"],
  ["5006: Error: invalid audio", 400, null],
  ["something else", 500, null],
])("Workers AI says '%s' → %i", async (message, status, retryAfter) => {
  const res = await transcribe(env(() => { throw new Error(message) }), window())
  expect(res.status).toBe(status)
  expect(res.headers.get("retry-after")).toBe(retryAfter)
})

test("the bot gets the sound it plays: 24 kHz 16-bit PCM without a header", async () => {
  let asked: Record<string, unknown> = {}
  await speak(env((_, input) => { asked = input; return new Response() }), { input: "hello", voice: "alloy" })
  expect(asked).toEqual({ text: "hello", speaker: "luna", encoding: "linear16", container: "none", sample_rate: 24000 })
})
