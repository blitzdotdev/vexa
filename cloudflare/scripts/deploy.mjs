/** `wrangler deploy`, and once more if it fails: a push of the image can time out, and the second one skips what is there. */
import { spawnSync } from "node:child_process"

const deploy = () => spawnSync("npx", ["wrangler", "deploy", ...process.argv.slice(2)], { stdio: "inherit", shell: process.platform === "win32" }).status ?? 1

process.exit(deploy() && deploy())
