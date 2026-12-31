/** Our image against Vexa's: the same files and settings, but for what the Dockerfile leaves out on purpose. */
import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"
import { promisify } from "node:util"
import { expect, test } from "vitest"

const OURS = "vexa-cloudflare:e2e"
const VEXAS = `vexaai/vexa-bot:${/^ARG VEXA=(\S+)$/m.exec(readFileSync("container/Dockerfile", "utf8"))![1]}`
const LEFT_OUT = /^\/ms-playwright\/(firefox|webkit|chromium_headless_shell)-|^\/app\/node_modules\/\.pnpm\/onnxruntime-node@[^/]+\/.*\/bin\/napi-v\d+\/((darwin|win32|linux\/arm64)(\/|$)|.*\/libonnxruntime_providers_(cuda|tensorrt)\.so$)/

const docker = async (...args: string[]): Promise<string> =>
  (await promisify(execFile)("docker", args, { maxBuffer: 64 * 1024 * 1024 })).stdout

/** path → kind, rights, owner, size (not a folder's: that is the file system's) and where a link leads. */
async function files(image: string): Promise<Map<string, string>> {
  const list = await docker("run", "--rm", "--user", "0", "--entrypoint", "find", image, "/", "-xdev",
    "(", "-path", "/proc", "-o", "-path", "/sys", "-o", "-path", "/dev", "-o", "-path", "/cloudflare", ")", "-prune",
    "-o", "-printf", "%p\\t%y %m %U:%G %s %l\\n")
  return new Map(list.replace(/\n$/, "").split("\n").map((line) => {
    const [path, about] = line.split("\t") as [string, string]
    return [path, about.startsWith("d") ? about.replace(/^(\S+ \S+ \S+) \d+/, "$1") : about]
  }))
}

test("every file of Vexa's image, but for what is left out on purpose", async () => {
  const [ours, vexas] = await Promise.all([files(OURS), files(VEXAS)])
  const different = [...vexas].filter(([path, about]) => !LEFT_OUT.test(path) && ours.get(path) !== about)
  expect(different.slice(0, 20)).toEqual([])
  expect([...ours.keys()].filter((path) => !vexas.has(path))).toEqual([])
  expect([...ours.keys()].filter((path) => LEFT_OUT.test(path))).toEqual([])
})

test("the settings of Vexa's image", async () => {
  const config = async (image: string) => {
    const { Env, User, WorkingDir } = JSON.parse(await docker("image", "inspect", image, "--format", "{{json .Config}}")) as { Env: string[]; User: string; WorkingDir: string }
    // Vexa stamps its release candidate's name there.
    return { Env: Env.filter((v) => !v.startsWith("VEXA_IMAGE_VERSION=")).sort(), User, WorkingDir }
  }
  expect(await config(OURS)).toEqual(await config(VEXAS))
})

test("the speaker detection for Teams and Zoom runs, from what is in the image alone", async () => {
  const js = `
    import { createRequire } from "node:module"
    import { PyannoteSegmenter } from "@vexa/mixed-pipeline"
    // As the bot does first (its spine-switch.ts): the model is in the image.
    const near = createRequire(createRequire(import.meta.url).resolve("@vexa/mixed-pipeline"))
    const { env } = await import(near.resolve("@huggingface/transformers").replace(/[^/]+$/, "transformers.node.mjs"))
    env.cacheDir = process.env.VEXA_HF_CACHE
    const s = await PyannoteSegmenter.create({ inferIntervalMs: 1000, freshWindowMs: 1000 })
    let runs = 0
    const run = s.runInference.bind(s)
    s.runInference = async (at) => { const found = await run(at); runs++; return found }
    // Two loud stretches with silence between them.
    for (let i = 0; i < 100; i++) {
      const loud = i < 40 || i > 60
      await s.appendFrame(Float32Array.from({ length: 1600 }, () => loud ? Math.random() - 0.5 : 0), i * 100)
    }
    console.log("model runs:", runs)`
  const out = await docker("run", "--rm", "--network", "none", "-w", "/app/meetings/bot", "--entrypoint", "node", OURS, "--input-type=module", "-e", js)
  expect(Number(/model runs: (\d+)/.exec(out)?.[1])).toBeGreaterThan(5)
})
