# The image we deploy (setup.ts builds it), with Vexa's mock worker (meetings/bot/mock) in place of the browser: the
# bot's real orchestrator, lifecycle, transcript and command code, and a made-up meeting. `bot_name: "mock:<scenario>"`
# picks what happens in it.
FROM vexa-cloudflare:e2e

COPY test/e2e/mock-worker.mjs /app/meetings/bot/mock-worker.mjs
ENV BOT_WORKER_ENTRY=mock-worker.mjs
