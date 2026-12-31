/** Runs the Worker locally (Cloudflare's own runtime, containers in Docker) for the end-to-end tests. */
import { spawn, spawnSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestProject } from "vitest/node"

const PORT = 8797
/** Where the tests have a door to the relay that they can shut (meetings.test.ts). */
const RELAY_DOOR = 8796

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  // The first run pulls Vexa's image.
  const built = spawnSync("docker", ["build", "-t", "vexa-cloudflare:e2e", "container"], { encoding: "utf8" })
  if (built.status !== 0) throw new Error(`the image was not built:\n${built.stderr || built.error}`)
  const state = await mkdtemp(join(tmpdir(), "vexa-e2e-"))
  // An Agent Socket relay to test links with (`cd relay && npx wrangler dev`); without one those tests are skipped.
  const relay = process.env.RELAY_URL ?? ""
  const dev = spawn("npx", ["wrangler", "dev", "-c", "test/e2e/wrangler.jsonc", "--port", String(PORT), "--persist-to", state,
    "--var", `AGENT_SOCKET_URL:http://localhost:${RELAY_DOOR}`], { detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: "false" } })
  let log = ""
  for (const out of [dev.stdout, dev.stderr]) out.on("data", (part) => { log += String(part) })
  const base = `http://localhost:${PORT}`
  const stop = async (): Promise<void> => {
    if (dev.exitCode === null) {
      const exited = new Promise((r) => dev.once("exit", r))
      process.kill(-dev.pid!, "SIGTERM")
      await exited
    }
    await rm(state, { recursive: true, force: true })
  }
  for (const until = Date.now() + 120_000; ;) {
    if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) break
    if (dev.exitCode !== null || Date.now() > until) {
      await stop()
      throw new Error(`wrangler dev did not start:\n${log}`)
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  project.provide("base", base)
  project.provide("relay", relay)
  project.provide("relayDoor", RELAY_DOOR)
  return async () => {
    if (process.env.E2E_LOG) console.log(log)
    await stop()
  }
}

declare module "vitest" {
  export interface ProvidedContext {
    base: string
    relay: string
    relayDoor: number
  }
}
