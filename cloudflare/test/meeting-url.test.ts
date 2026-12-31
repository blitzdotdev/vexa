import { expect, test } from "vitest"
import { meetingTarget, parseMeetingUrl, withoutPasscode } from "../src/meeting-url"

test.each([
  ["https://meet.google.com/abc-defg-hij?authuser=1", "google_meet", "abc-defg-hij", "https://meet.google.com/abc-defg-hij"],
  ["abc-defg-hij", "google_meet", "abc-defg-hij", "https://meet.google.com/abc-defg-hij"],
  ["https://us02web.zoom.us/j/81234567890?pwd=s3c", "zoom", "81234567890", "https://us02web.zoom.us/j/81234567890?pwd=s3c"],
  ["https://teams.live.com/meet/9361234567890?p=xYz", "teams", "9361234567890", "https://teams.live.com/meet/9361234567890?p=xYz"],
  ["https://teams.microsoft.com/l/meetup-join/19%3ameeting_AbC%40thread.v2/0?context=x", "teams", "19:meeting_AbC@thread.v2", undefined],
  ["https://meet.jit.si/My%20Room", "jitsi", "My%20Room", "https://meet.jit.si/My%20Room"],
  ["https://meet.example.org/daily", "jitsi", "daily@meet.example.org", "https://meet.example.org/daily"],
])("%s", (link, platform, nativeId, url) => {
  expect(parseMeetingUrl(link)).toMatchObject({ platform, nativeId, ...(url ? { url } : {}) })
})

test.each([
  "https://meet.google.com/landing", "http://meet.google.com/abc-defg-hij", "https://meet.google.com.evil.example/abc-defg-hij/x",
  "https://evil-zoom.us/j/81234567890", "https://example.com/", "https://10.0.0.1/daily", "not a link", "",
])("not a meeting: %s", (link) => {
  expect(parseMeetingUrl(link)).toBeNull()
})

test("the passcode comes from the link unless it is given", () => {
  const link = "https://us02web.zoom.us/j/81234567890?pwd=inlink"
  expect(meetingTarget({ meeting_url: link }).passcode).toBe("inlink")
  expect(meetingTarget({ meeting_url: link, passcode: "given" }).passcode).toBe("given")
})

test.each([
  ["https://us02web.zoom.us/j/81234567890?pwd=s3cret#success", "https://us02web.zoom.us/j/81234567890"],
  ["https://teams.live.com/meet/9361234567890?p=s3cret", "https://teams.live.com/meet/9361234567890"],
  ["https://me:s3cret@meet.example.org/daily?jwt=s3cret", "https://meet.example.org/daily"],
])("%s without its passcode", (link, shown) => {
  expect(withoutPasscode(link)).toBe(shown)
})

test("a platform and an id are enough for Google Meet and numbered Teams meetings", () => {
  expect(meetingTarget({ platform: "google_meet", native_meeting_id: "abc-defg-hij" }).url).toBe("https://meet.google.com/abc-defg-hij")
  expect(meetingTarget({ platform: "teams", native_meeting_id: "123456789012345", passcode: "a b" }).url)
    .toBe("https://teams.microsoft.com/meet/123456789012345?p=a+b")
})

test.each([
  [{ platform: "zoom", native_meeting_id: "81234567890" }, "whole meeting_url"],
  [{ platform: "webex", native_meeting_id: "1" }, "not supported"],
  [{ platform: "zoom", meeting_url: "https://meet.google.com/abc-defg-hij" }, "does not match"],
  [{ meeting_url: "https://example.com" }, "not a meeting link"],
  [{}, "send meeting_url"],
])("refused with 422: %j", (ask, why) => {
  expect(() => meetingTarget(ask)).toThrow(expect.objectContaining({ status: 422, message: expect.stringContaining(why) }))
})
