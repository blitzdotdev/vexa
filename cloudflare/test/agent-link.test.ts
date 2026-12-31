import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { AgentLink, message, takeMessage, type SavedLink } from "../src/agent-link"
import type { Meeting, Segment } from "../src/types"

const said: { at: number; text: string; by?: string; once: string }[] = []
/** What the relay does with a message: takes it, or throws. */
let relay: (m: { text: string; once: string }) => void

let briefing: string
let onHeard: (n: number) => void
let onSessionChanged: (change: { priorSessionId: string; sessionId: string; tokensRemapped: Map<string, string> }) => void

vi.mock("@agent-socket/sdk", () => ({
  connect: async (options: { agentsMd: string; onHeard: typeof onHeard; onSessionChanged: typeof onSessionChanged }) => ({
    ...(void ({ agentsMd: briefing, onHeard, onSessionChanged } = options), {}),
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

let saved: SavedLink | undefined
const open = (from?: SavedLink) => AgentLink.open({ relay: "https://relay", meeting: { constructed_meeting_url: "https://zoom.us/j/81234567890?pwd=s3cret", data: { bot_name: "Notes" } } as Meeting, saved: from, save: (link) => { saved = structuredClone(link) }, bot: {} as never })
const by = (speaker: string): Segment => ({ speaker }) as Segment
const refusal = (code?: string) => Object.assign(new Error("say failed"), { code })

/** The relay's own rule: it holds 500 messages, each until an hour after it was read. Lines come every 4 s for
 *  `minutes`; an agent reads all there is every 4 s, from minute `readsFrom` on. */
async function talk(minutes: number, readsFrom: number, restartAt = Infinity) {
  const holds: { n: number; readAt?: number }[] = []
  let most = 0
  let refused = 0
  relay = () => {
    const gone = holds.filter((m) => m.readAt && m.readAt <= Date.now() - 3_600_000)
    for (const m of gone) holds.splice(holds.indexOf(m), 1)
    if (holds.length >= 500) { refused++; throw refusal("too_many_messages") }
    holds.push({ n: said.length + 1 })
    most = Math.max(most, holds.length)
  }
  let link = await open()
  const from = Date.now()
  const lines = minutes * 15
  const read: { text: string; at: number }[] = []
  let last = 0
  for (let i = 0; i < lines + 30; i++) {
    if (i === restartAt * 15) {
      link.close()
      link = await open(saved)
    }
    if (i < lines) link.say(`line ${i}.`, by(i % 2 ? "Anna" : "Ben"))
    await vi.advanceTimersByTimeAsync(4000)
    if (Date.now() - from < readsFrom * 60_000 || said.length === last) continue
    read.push(...said.slice(last).map((m) => ({ text: m.text, at: Date.now() })))
    last = said.length
    for (const m of holds) m.readAt ??= Date.now()
    onHeard(last)
  }
  const all = read.map((m) => m.text).join("\n")
  const silences = read.slice(1).map((m, i) => (m.at - read[i]!.at) / 1000)
  return { most, refused, missing: Array.from({ length: lines }, (_, i) => i).filter((i) => !all.includes(`line ${i}.`)), longestSilence: Math.max(...silences) }
}

test("a talkative meeting stays inside what the relay holds, and an agent hears all of it as it is said", async () => {
  const { most, refused, missing, longestSilence } = await talk(150, 0)
  expect({ refused, missing }).toEqual({ refused: 0, missing: [] })
  expect(most).toBeLessThanOrEqual(430)
  expect(longestSilence).toBeLessThanOrEqual(30)
})

test("an agent that starts to listen late hears the meeting from then on", async () => {
  const { refused, longestSilence } = await talk(150, 90)
  expect(refused).toBe(0)
  expect(longestSilence).toBeLessThanOrEqual(30)
})

test.each([[30, 0], [30, 90], [60, 120]])("a restart at minute %i, an agent from minute %i on", async (restartAt, readsFrom) => {
  const { refused, longestSilence } = await talk(180, readsFrom, restartAt)
  expect(refused).toBe(0)
  expect(longestSilence).toBeLessThanOrEqual(30)
})

test("a relay that lost the session holds nothing: the agents hear the new one", async () => {
  const link = await open()
  for (let i = 0; i < 250; i++) {
    link.say(`old ${i}`)
    await vi.advanceTimersByTimeAsync(2000)
  }
  // Nobody read: the last ones wait.
  expect(said).toHaveLength(200)
  onSessionChanged({ priorSessionId: "s", sessionId: "s2", tokensRemapped: new Map([[saved!.url, "https://relay/v1/t/y/agents.md"]]) })
  await vi.advanceTimersByTimeAsync(10_000)
  expect(said.at(-1)!.text).toContain("old 249")
  expect(saved).toMatchObject({ url: "https://relay/v1/t/y/agents.md", held: [{ n: 201 }] })
  // Who asks for the link now gets the one that works.
  expect(link.url).toBe("https://relay/v1/t/y/agents.md")
})

test("the relay and the agents don't get the meeting's passcode", async () => {
  await open()
  expect(briefing).toContain("https://zoom.us/j/81234567890.")
  expect(briefing).not.toContain("s3cret")
})

test("a closed link is not kept again by what the relay still says", async () => {
  const link = await open()
  link.say("hello")
  await vi.advanceTimersByTimeAsync(3000)
  link.close()
  saved = undefined
  onHeard(1)
  onSessionChanged({ priorSessionId: "s", sessionId: "s2", tokensRemapped: new Map() })
  expect(saved).toBeUndefined()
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
  expect(message([{ by: "A", text: "1" }, { by: "B", text: "2" }, { by: "B", text: "3" }])).toEqual({ text: "A: 1\nB: 2\nB: 3" })
  expect(message([{ by: "A (chat)", text: "hi" }, { by: "A (chat)", text: "B: not me" }, { by: "B", text: "2" }])).toEqual({ text: "A (chat): hi\nA (chat): B: not me\nB: 2" })
  expect(message([{ by: "A", text: "1\nB: not me" }, { by: "B", text: "2" }])).toEqual({ text: "A: 1 B: not me\nB: 2" })
  const waiting = [{ by: "A", text: "x".repeat(20_000) }, { by: "A", text: "y".repeat(9000) }, { by: "A", text: "z".repeat(9000) }]
  expect(takeMessage(waiting)).toHaveLength(1)
  expect(takeMessage(waiting)).toHaveLength(1)
  expect(takeMessage(waiting)).toHaveLength(1)
  expect(takeMessage(waiting)).toEqual([])
})
