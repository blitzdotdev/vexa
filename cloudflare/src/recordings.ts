/** Where a meeting's files are in the bucket. */
import type { Env } from "./types"

export const meetingPrefix = (meetingId: number): string => `meetings/${meetingId}/`
export const recordingPrefix = (meetingId: number): string => `${meetingPrefix(meetingId)}audio/`
export const screenshotKey = (meetingId: number): string => `${meetingPrefix(meetingId)}join-failure.png`

/** Every key under `prefix`, in order. */
export async function* keys(env: Env, prefix: string): AsyncGenerator<string> {
  for (let cursor: string | undefined; ;) {
    const page = await env.RECORDINGS.list({ prefix, cursor })
    for (const object of page.objects) yield object.key
    if (!page.truncated) return
    cursor = page.cursor
  }
}

/** Delete every file under `prefix`. */
export async function clear(env: Env, prefix: string): Promise<void> {
  for (;;) {
    const { objects } = await env.RECORDINGS.list({ prefix })
    if (!objects.length) return
    await env.RECORDINGS.delete(objects.map((o) => o.key))
  }
}
