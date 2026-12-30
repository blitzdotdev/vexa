# The image we deploy, with Vexa's mock worker (meetings/bot/mock) in place of the browser: the bot's real orchestrator,
# lifecycle, transcript and command code, and a made-up meeting. `bot_name: "mock:<scenario>"` picks what happens in it.
FROM vexaai/vexa-bot:v1.0.2

COPY container/redis-shim.mjs container/start.sh /cloudflare/
COPY test/e2e/mock-worker.mjs /app/meetings/bot/mock-worker.mjs
ENV BOT_WORKER_ENTRY=mock-worker.mjs

ENTRYPOINT ["/bin/bash", "/cloudflare/start.sh"]
