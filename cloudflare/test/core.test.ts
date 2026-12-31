import { beforeEach, expect, test, vi } from "vitest"
import { sendBot, type BotRequest } from "../src/core"
import type { BotOptions } from "../src/meeting-bot"
import type { Env, Meeting, MeetingPatch } from "../src/types"

vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {}, DurableObject: class {} }))

let meeting: Meeting
let started: BotOptions
/** What starting the bot's container comes to. */
let start: () => void

const env = {
  MEETINGS: {
    idFromName: () => "all",
    get: () => ({
      create: async (ask: { data: Meeting["data"] }) => ({ created: (meeting = { id: 1, status: "requested", completion_reason: null, data: ask.data } as Meeting) }),
      get: async () => meeting,
      update: async (_: number, patch: MeetingPatch) => { meeting = { ...meeting, ...patch, data: { ...meeting.data, ...patch.data } } },
    }),
  },
  MEETING_BOT: {
    idFromName: () => "1",
    get: () => ({ start: async (_: Meeting, options: BotOptions) => { started = options; start() }, stop: async () => false }),
  },
} as unknown as Env

const send = (more: BotRequest = {}) => sendBot(env, { meeting_url: "https://meet.google.com/abc-defg-hij", ...more })
beforeEach(() => { start = () => { /* it starts */ } })

test("a bot that didn't start is an error, not a meeting", async () => {
  start = () => { meeting = { ...meeting, status: "failed", completion_reason: "join_failure", data: { reason: "the bot's container did not start: no such image" } } }
  await expect(send()).rejects.toMatchObject({ status: 503, message: expect.stringContaining("no such image") })
  start = () => { throw new Error("the object is gone") }
  await expect(send()).rejects.toMatchObject({ status: 503, message: expect.stringContaining("the object is gone") })
  expect(meeting.status).toBe("failed")
})

test("a bot somebody stopped while it was being sent is a stopped meeting", async () => {
  start = () => { meeting = { ...meeting, status: "failed", completion_reason: "stopped" } }
  await expect(send()).resolves.toMatchObject({ running: false, meeting: { status: "failed" } })
})

test("fast transcription is a choice for each bot", async () => {
  await send()
  expect(started.fast).toBe(false)
  await send({ fast_transcription: true })
  expect(started.fast).toBe(true)
  expect(meeting.data.fast_transcription).toBe(true)
  await expect(send({ fast_transcription: "yes" as never })).rejects.toMatchObject({ status: 422 })
  // Vexa's bot would ignore it there, and nobody would hear of it.
  for (const meeting_url of ["https://teams.live.com/meet/9361234567890?p=x", "https://meet.jit.si/room"]) {
    await expect(send({ meeting_url, fast_transcription: true })).rejects.toMatchObject({ status: 422 })
  }
})

test("a notice that can't be posted costs no transcript, unless the request says so", async () => {
  await send({ chat_notice: "A bot is listening." })
  expect(started).toMatchObject({ chatNotice: "A bot is listening.", chatNoticeFirst: false })
  await send({ chat_notice: "A bot is listening.", chat_notice_first: true })
  expect(started.chatNoticeFirst).toBe(true)
  expect(meeting.data.chat_notice_first).toBe(true)
  await expect(send({ chat_notice_first: true })).rejects.toMatchObject({ status: 422 })
  // What can't work is refused, as in Vexa: nobody would hear of it in the meeting.
  await expect(send({ chat_notice: "  \n" })).rejects.toMatchObject({ status: 422 })
  await expect(send({ chat_stop_words: ["stop", "!!"] })).rejects.toMatchObject({ status: 422 })
  await send({ chat_stop_words: [" halt ", "停止"] })
  expect(started.chatStopWords).toEqual(["halt", "停止"])
})
