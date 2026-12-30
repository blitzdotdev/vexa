# Vexa's bot, exactly as Vexa publishes it, with a Redis stand-in beside it (redis-shim.mjs says why).
# To take a new Vexa release: change the tag and run the tests (README, "Updating").
FROM vexaai/vexa-bot:v1.0.2

COPY redis-shim.mjs start.sh /cloudflare/

ENTRYPOINT ["/bin/bash", "/cloudflare/start.sh"]
