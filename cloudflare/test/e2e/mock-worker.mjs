import "tsx"

const config = JSON.parse(process.env.VEXA_BOT_CONFIG)

/** A bot that takes its time after `leave`, as the real one does while words are still owed to it: it stops listening
 *  for commands, and says at the end whether it was hurried by a signal. */
async function slowToLeave() {
  const { createClient } = await import("redis")
  const report = (status, more = {}) => fetch(config.meetingApiCallbackUrl, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ connection_id: config.connectionId, status, ...more }),
  })
  let hurried = false
  process.on("SIGTERM", () => { hurried = true })
  const client = createClient({ url: config.redisUrl })
  await client.connect()
  const left = new Promise((leave) => client.subscribe(`bot_commands:meeting:${config.meeting_id}`, leave))
  await report("active")
  await left
  await client.quit()
  await new Promise((r) => setTimeout(r, 6000))
  await report("completed", { completion_reason: "stopped", reason: hurried ? "hurried by a signal" : "in its own time" })
}

/** A bot that goes on sending after it has reported its end: words, sound and a picture, many at a time. */
async function talksOn() {
  const { createClient } = await import("redis")
  const door = new URL(config.meetingApiCallbackUrl).origin
  const report = (status) => fetch(config.meetingApiCallbackUrl, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ connection_id: config.connectionId, status }),
  })
  const client = createClient({ url: config.redisUrl })
  await client.connect()
  let n = 0
  const send = async () => {
    const i = n++
    const segment = { segment_id: String(i), speaker: "Anna", text: `word ${i}`, start: i, end: i + 1, completed: true }
    const sound = new FormData()
    sound.set("metadata", JSON.stringify({ format: "webm" }))
    sound.set("chunk_seq", String(i)); sound.set("is_final", "false"); sound.set("file", new Blob(["x".repeat(200_000)]), "a.webm")
    const picture = new FormData()
    picture.set("file", new Blob(["png"]), "p.png")
    await Promise.allSettled([
      client.xAdd("transcription_segments", "*", { payload: JSON.stringify({ type: "transcription", meeting_id: config.meeting_id, segments: [segment] }) }),
      fetch(`${door}/internal/recordings/upload`, { method: "POST", body: sound }),
      fetch(`${door}/internal/join-evidence/screenshot`, { method: "POST", body: picture }),
    ])
  }
  await report("active")
  await send()
  await report("completed")
  const until = Date.now() + 15_000
  await Promise.all(Array.from({ length: 8 }, async () => { while (Date.now() < until) await send() }))
}

const special = { "slow to leave": slowToLeave, "talks on": talksOn }[config.botName]
if (special) {
  await special()
  process.exit(0)
}
const { main } = await import("./mock/main.ts")
process.exit(await main())
