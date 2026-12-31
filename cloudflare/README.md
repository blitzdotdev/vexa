# Vexa on Cloudflare

Send a bot to a Google Meet, Teams, Zoom or Jitsi meeting, read what is said while it is said, and let your agent take part. It runs in your own Cloudflare account: no server, no Postgres, no Redis.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/blitzdotdev/vexa/tree/main/cloudflare)

This is a folder in a fork of [Vexa](https://github.com/Vexa-ai/vexa) (Apache-2.0). The bot is Vexa's published image: the same files, in smaller layers that Cloudflare's registry takes in time, and without the browsers it doesn't use. The services around it are replaced by one small Worker.

> **New.** First live meeting on 2026-12-31: a Google Meet with one person. The bot was let in as a guest, heard and named the speaker, and wrote in the chat. Not tried live yet: several people at once, a full hour, speaking, Teams, Zoom and Jitsi.

## Deploy

You need the Workers Paid plan (containers). Press the button, or, with Docker running:

```bash
git clone https://github.com/blitzdotdev/vexa && cd vexa/cloudflare
```

```bash
npm install && npx wrangler secret put API_KEY && npm run deploy
```

`API_KEY` is a key you make up (`openssl rand -hex 32`). Whoever has it can send bots and read every transcript.

## Use it with an agent

```bash
curl -X POST "$VEXA/v1/meet" -H "X-API-Key: $API_KEY" -d '{"url": "https://meet.google.com/abc-defg-hij", "name": "Notes"}'
```

The answer has a `link` ([Agent Socket](https://agentsocket.dev)) and a `paste`, a line to give to any agent. On that link the agent hears the meeting (`/read?wait=true`, with who said it), catches up (`/transcript`), writes in the chat (`/chat`), speaks (`/speak`, if you sent `"voice_agent_enabled": true`) and leaves (`/leave`). Several agents can share the link. It stops working an hour after the meeting. Asking again for the same meeting gives the same link.

For an agent that talks with the meeting, send `"fast_transcription": true` (Google Meet and Zoom). The bot then passes on its first transcription of each stretch of speech, without the second one that corrects it and joins it to whole sentences: lines come some seconds sooner, but as short pieces of a few words, with a few more mistakes. Let such an agent follow with `/transcript` and `"wait": true`, which answers the moment a line is finished; `/read` puts lines together, for up to 20 seconds once much has been said.

The transcript passes through the relay in `AGENT_SOCKET_URL` only if you ask for a link. [You can run your own](https://github.com/blitzdotdev/agent-socket/blob/master/docs/self-hosting.md).

## Use it as Vexa's API

The same addresses and answers as [Vexa's API](https://docs.vexa.ai/api/meetings), so its clients work with `X-API-Key` and your Worker's address:

| | |
|---|---|
| `POST /bots` | send a bot: `meeting_url`, or `platform` and `native_meeting_id` |
| `GET /bots`, `GET /bots/status`, `DELETE /bots/{platform}/{id}` | list, running now, stop |
| `GET /transcripts/{platform}/{id}` | the transcript so far |
| `WS /ws` | the transcript and the bot's status, live |
| `GET`, `POST /bots/{platform}/{id}/chat` | read and write the meeting's chat |
| `POST`, `DELETE /bots/{platform}/{id}/speak`; `PUT …/config` | speak, stop speaking; change the language |
| `GET /meetings`, `GET`, `DELETE /meetings/{id}` | meetings; delete what was said and recorded |
| `GET /recordings`, `…/{id}`, `…/{id}/media/1/raw` | recordings, if `recording_enabled` |

`POST /bots` takes `bot_name`, `passcode`, `language`, `allowed_languages`, `task`, `transcribe_enabled`, `fast_transcription`, `recording_enabled`, `voice_agent_enabled`, `chat_notice`, `chat_notice_first`, `chat_stop_words` and `automatic_leave`. It refuses any other field with `422` rather than ignore it.

When a bot doesn't get in, `GET /meetings/{id}` says why, and `GET /meetings/{id}/join-screenshot` shows its screen.

Not here: the dashboard, several users, webhooks, calendars, bots signed in with an account, screen recording, seeking in a recording (the whole file is sent; if the bot's recorder had to start again, each start is a file of its own in `media_files`), Vexa's MCP server (agents use the link above).

## Settings

In `wrangler.jsonc`, or in the Worker's settings:

| | |
|---|---|
| `RECORDING_ENABLED` | `true` records every meeting unless a request says otherwise. Default `false` |
| `MAX_BOTS` | bots at the same time. Default 5 |
| `BOT_INSTANCE` | the container's [size](https://developers.cloudflare.com/containers/platform/limits/#instance-types). Default `standard-3` |
| `SPEECH_MODEL`, `VOICE_MODEL` | Workers AI models for listening and speaking |
| `TRANSCRIPTION_SERVICE_URL`, `TRANSCRIPTION_SERVICE_TOKEN` | an OpenAI-compatible speech service in place of Workers AI. The bot then gets the token |
| `BOT_HIDE_AUTOMATION` | `false`: the browser doesn't hide that it is automated, as [Vexa does by default](../README.md#or-self-host-the-whole-stack); Meet may then refuse more guests |

**Cost**, from Cloudflare's list prices: about $0.15 for an hour of meeting (`standard-3` with one of its two CPUs busy), plus $0.05 to $0.08 for each hour that people talk: Whisper costs $0.03 an hour, and the bot sends most sound two or three times. The Workers Paid plan includes some of both.

**Privacy.** The bot is in the meeting under the name you give it: tell people, or let it say so itself with `chat_notice`, a text for the meeting's chat. As in Vexa, the bot starts at once and stays also when the notice can't be posted, so check that it shows. With `"chat_notice_first": true` nothing is transcribed or recorded before the notice is posted, and a bot that can't post it leaves. Agents see the meeting's link without its passcode. Transcripts stay in your account until you delete them; deleting (`DELETE /meetings/{id}`) says `pending` for as long as the relay can't be reached to end the meeting's agent link. Vexa's raw debugging copy of the sound is off.

## How it works

```
 you, your agent ──▶ Worker (src/index.ts: two thin APIs over src/core.ts)
                       ├─ Meetings    one Durable Object: the list of meetings, live sockets
                       └─ MeetingBot  one per meeting: the transcript, the agent link
                            │  ▲
                   commands ▼  │ status, transcript, recording, speech (src/door.ts)
                          container: Vexa's bot + a Redis stand-in
```

| Vexa's service | Here |
|---|---|
| Redis | `container/redis-shim.mjs`. Vexa's contract names the six commands a bot may use; this answers them beside the bot and passes them on |
| meeting-api, gateway, admin-api, Postgres | the Worker and its Durable Objects |
| runtime | Cloudflare Containers, one per meeting |
| transcription | Workers AI (`src/speech.ts`) |
| object storage | R2 |

The bot reaches the Worker under a made-up host name that Cloudflare hands over inside your account, so those routes have no public address and the container holds none of your keys.

## Updating

A new Vexa release is a new image tag, as long as the contracts between the bot and its services still fit. The tests check that against Vexa's own schemas and mock bot.

```bash
scripts/update-vexa.sh v1.0.3
```

It merges the release into the fork, changes the tag and runs the tests. This fork only adds this folder and `.github/README.md`, so upstream's changes don't conflict with ours. If you deployed with the button you have only this folder: change the tag in `container/Dockerfile`.

## Develop

```bash
npm run check && npm test
```

```bash
npm run test:e2e
```

The second needs Docker and pulls the bot's image (2 GB). With an Agent Socket relay running (`cd relay && npx wrangler dev --port 8798` in its repository) and `RELAY_URL=http://localhost:8798`, it tests the links too.
