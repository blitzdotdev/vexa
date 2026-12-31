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

if (config.botName === "slow to leave") {
  await slowToLeave()
  process.exit(0)
}
const { main } = await import("./mock/main.ts")
process.exit(await main())
