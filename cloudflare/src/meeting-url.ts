/** A meeting link → the platform and the id Vexa's API knows the meeting by (the rules of its meeting_link.py). */
import { HttpError, type Platform } from "./types"

export interface MeetingTarget {
  platform: Platform
  nativeId: string
  url: string
  passcode?: string
}

const PLATFORMS: readonly string[] = ["google_meet", "teams", "zoom", "jitsi"]
const MEET_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/
const TEAMS_HOSTS = ["teams.microsoft.com", "teams.live.com", "teams.microsoft.us", "teams.cloud.microsoft"]
const ZOOM_HOSTS = ["zoom.us", "zoom.com", "zoomgov.com"]

const on = (host: string, domains: string[]): boolean => domains.some((d) => host === d || host.endsWith(`.${d}`))

/** The meeting behind a link, or null when it isn't a link to one we know. */
export function parseMeetingUrl(raw: string): MeetingTarget | null {
  const value = raw.trim()
  if (MEET_CODE.test(value.toLowerCase())) return meet(value.toLowerCase())
  const url = URL.parse(value)
  // An address in place of a name is never a meeting; the bot also refuses names that lead to private addresses.
  if (!url || url.protocol !== "https:" || !/[a-z]/i.test(url.hostname.split(".").at(-1) ?? "")) return null
  const host = url.hostname.toLowerCase()

  if (on(host, ["meet.google.com"])) {
    const code = url.pathname.split("/").filter(Boolean).at(-1)?.toLowerCase() ?? ""
    return MEET_CODE.test(code) ? meet(code) : null
  }
  if (on(host, ZOOM_HOSTS)) {
    const id = /\d{9,11}/.exec(url.pathname)?.[0]
    return id ? { platform: "zoom", nativeId: id, url: url.href, passcode: param(url, "pwd", "password") } : null
  }
  if (on(host, TEAMS_HOSTS)) {
    const thread = /19:meeting_[^@%\s/]{1,256}@thread\.v2/i.exec(decode(value))?.[0]
    const id = thread ?? /\/meet\/([^/?#]+)/i.exec(url.pathname)?.[1]
    return id ? { platform: "teams", nativeId: id, url: url.href, passcode: param(url, "p") } : null
  }
  if (host === "meet.jit.si" || host.includes("jitsi") || host.split(".").includes("meet")) {
    const room = url.pathname.replace(/^\/+|\/+$/g, "")
    if (!room || room.includes("/")) return null
    return { platform: "jitsi", nativeId: host === "meet.jit.si" ? room : `${room}@${host}`, url: url.href }
  }
  return null
}

/** The meeting a `POST /bots` body names: a link, or a platform and an id. */
export function meetingTarget(ask: {
  platform?: string | null
  native_meeting_id?: string | null
  meeting_url?: string | null
  passcode?: string | null
}): MeetingTarget {
  const { platform, native_meeting_id: id, meeting_url: link } = ask
  if (platform && !PLATFORMS.includes(platform)) {
    throw new HttpError(422, `platform '${platform}' is not supported here: use one of ${PLATFORMS.join(", ")}`)
  }
  const passcode = ask.passcode || undefined
  if (link) {
    const parsed = parseMeetingUrl(link)
    if (!parsed) throw new HttpError(422, "meeting_url is not a meeting link we recognise, so native_meeting_id is missing")
    if (platform && platform !== parsed.platform) {
      throw new HttpError(422, `platform '${platform}' does not match meeting_url, which is a ${parsed.platform} link`)
    }
    return { ...parsed, nativeId: id || parsed.nativeId, passcode: passcode ?? parsed.passcode }
  }
  if (!platform || !id) throw new HttpError(422, "send meeting_url, or platform and native_meeting_id")
  if (platform === "google_meet") {
    if (!MEET_CODE.test(id)) throw new HttpError(422, "a Google Meet native_meeting_id looks like abc-defg-hij")
    return meet(id)
  }
  if (platform === "teams" && /^\d{10,17}$/.test(id)) {
    const url = new URL(`https://teams.microsoft.com/meet/${id}`)
    if (passcode) url.searchParams.set("p", passcode)
    return { platform, nativeId: id, url: url.href, passcode }
  }
  throw new HttpError(422, `${platform} needs the whole meeting_url`)
}

/** The link without what lets somebody in: passcodes and tokens are in its query. What agents and old meetings show. */
export function withoutPasscode(link: string): string {
  const url = URL.parse(link)
  return url ? url.origin + url.pathname : ""
}

const meet = (code: string): MeetingTarget =>
  ({ platform: "google_meet", nativeId: code, url: `https://meet.google.com/${code}` })

const param = (url: URL, ...names: string[]): string | undefined =>
  names.map((n) => url.searchParams.get(n)).find(Boolean) ?? undefined

function decode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}
