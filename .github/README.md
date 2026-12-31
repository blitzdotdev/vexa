# Vexa on Cloudflare

Send a bot to a Google Meet, Teams, Zoom or Jitsi meeting, read what is said while it is said, and let your agent take part. It runs in your own Cloudflare account: no server, no Postgres, no Redis.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/blitzdotdev/vexa/tree/main/cloudflare)

You need Cloudflare's Workers Paid plan, and an `API_KEY` that you make up (`openssl rand -hex 32`).

**[How to use it, what it costs, and what isn't tried yet](https://github.com/blitzdotdev/vexa/blob/main/cloudflare/README.md)**

---

This is a fork of [Vexa](https://github.com/Vexa-ai/vexa) (Apache-2.0), open-source meeting bots and transcription. Ours is the [`cloudflare/`](https://github.com/blitzdotdev/vexa/tree/main/cloudflare) folder, and this page; everything else is Vexa's, unchanged: [Vexa's README](https://github.com/blitzdotdev/vexa/blob/main/README.md).
