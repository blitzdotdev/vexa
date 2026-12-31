import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { AgentLink, message, takeMessage } from "../src/agent-link"
import type { Meeting, Segment } from "../src/types"

const said: { at: number; text: string; by?: string; once: string }[] = []
/** What the relay does with a message: takes it, or throws. */
let relay: (m: { text: string; once: string }) => void

vi.mock("@agent-socket/sdk", () => ({
  connect: async () => ({
    sessionId: "s", resumeSecret: "r",
    mintAgentToken: async () => ({ url: "https://relay/v1/t/x/agents.md" }),
    say: async (text: string, o: { by?: string; once: string }) => {
      relay({ text, once: o.once })
      said.push({ at: Date.now(), text, by: o.by, once: o.once })
      return { n: said.length }
    },
    close: () => { /* nothing to close */ },
  }),
}))

beforeEach(() => { vi.useFakeTimers(); said.length = 0; relay = () => { /* takes it */ } })
afterEach(() => { vi.useRealTimers() })

const open = () => AgentLink.open({ relay: "https://relay", meeting: { data: { bot_name: "Notes" } } as Meeting, save: () => { /* not kept */ }, bot: {} as never })
const by = (speaker: string): Segment => ({ speaker }) as Segment
const refusal = (code?: string) => Object.assign(new Error("say failed"), { code })

test("a talkative two-hour meeting stays under the relay's 500 messages an hour, and every line arrives", async () => {
  const link = await open()
  const lines = 2 * 60 * 60 / 4
  for (let i = 0; i < lines; i++) {
    link.say(`line ${i}.`, by(i % 2 ? "Anna" : "Ben"))
    await vi.advanceTimersByTimeAsync(4000)
  }
  await vi.advanceTimersByTimeAsync(30_000)
  const all = said.map((m) => m.text).join("\n")
  expect(Array.from({ length: lines }, (_, i) => i).filter((i) => !all.includes(`line ${i}.`))).toEqual([])
  const most = Math.max(...said.map((m) => said.filter((n) => n.at > m.at - 3_600_000 && n.at <= m.at).length))
  expect(most).toBeLessThanOrEqual(430)
})

test("while the relay is full the lines wait, and go out together", async () => {
  relay = () => { throw refusal("too_many_messages") }
  const link = await open()
  link.say("one", by("Anna"))
  await vi.advanceTimersByTimeAsync(3000)
  link.say("two", by("Anna"))
  await vi.advanceTimersByTimeAsync(20_000)
  expect(said).toEqual([])
  relay = () => { /* has room again */ }
  await vi.advanceTimersByTimeAsync(10_000)
  expect(said).toMatchObject([{ text: "one\ntwo", by: "Anna" }])
})

test("a lost answer: the same message again, with the same id", async () => {
  const tries: { text: string; once: string }[] = []
  relay = (m) => { if (tries.push(m) < 3) throw refusal() }
  const link = await open()
  link.say("hello")
  await vi.advanceTimersByTimeAsync(30_000)
  expect(new Set(tries.map((t) => t.once)).size).toBe(1)
  expect(said).toMatchObject([{ text: "hello", by: "Notes (bot)" }])
})

test("one message holds what was said together, up to its size", () => {
  expect(message([{ by: "A", text: "1" }, { by: "A", text: "2" }])).toEqual({ by: "A", text: "1\n2" })
  expect(message([{ by: "A", text: "1" }, { by: "B", text: "2" }, { by: "B", text: "3" }])).toEqual({ text: "A: 1\nB: 2\n3" })
  const waiting = [{ by: "A", text: "x".repeat(20_000) }, { by: "A", text: "y".repeat(9000) }, { by: "A", text: "z".repeat(9000) }]
  expect(takeMessage(waiting)).toHaveLength(1)
  expect(takeMessage(waiting)).toHaveLength(1)
  expect(takeMessage(waiting)).toHaveLength(1)
  expect(takeMessage(waiting)).toEqual([])
})
