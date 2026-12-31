/** The Worker as deployed, plus stand-ins for what a local run doesn't have. */
import { WorkerEntrypoint } from "cloudflare:workers"
import worker from "../../src/index"
import type { Env } from "../../src/types"
export { BotDoor, MeetingBot, Meetings } from "../../src/index"

export default {
  /** The Worker, and what is in the bucket. */
  async fetch(request, env): Promise<Response> {
    if (new URL(request.url).pathname !== "/test/bucket") return worker.fetch(request as never, env)
    return Response.json((await env.RECORDINGS.list()).objects.map((o) => o.key))
  },
} satisfies ExportedHandler<Env>

/** Workers AI: it answers what it was asked, so a test can see it. */
export class FakeAI extends WorkerEntrypoint {
  run(model: string, input: Record<string, unknown>): object {
    if (model.includes("aura")) return new Response(JSON.stringify(input))
    if (atob(String(input.audio)).startsWith("bad")) throw new Error("5006: Error: invalid audio")
    if (atob(String(input.audio)).startsWith("busy")) throw new Error("3040: Capacity temporarily exceeded, please try again.")
    return {
      text: "hello", transcription_info: { language: "en", language_probability: 0.9, duration: 1.5 },
      segments: [{ start: 0, end: 1.5, text: "hello", avg_logprob: -0.1, no_speech_prob: 0.01, compression_ratio: 1, words: [{ word: " hello", start: 0, end: 1.5 }] }],
    }
  }
}
