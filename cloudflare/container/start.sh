#!/bin/bash
# Start the Redis stand-in, then hand over to the bot image's own entrypoint, which stays the container's main process:
# it passes signals on to the bot, and the container ends when the bot does.
node /cloudflare/redis-shim.mjs &

for _ in $(seq 50); do
  (exec 3<>/dev/tcp/127.0.0.1/6379) 2>/dev/null && break
  sleep 0.1
done

exec /app/entrypoint.sh
