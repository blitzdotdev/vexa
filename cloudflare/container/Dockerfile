# syntax=docker/dockerfile:1.20
# Vexa's bot, exactly as Vexa publishes it, with a Redis stand-in beside it (redis-shim.mjs says why).
# To take a new Vexa release: change the tag and run the tests (README, "Updating").
ARG VEXA=v1.0.2
FROM vexaai/vexa-bot:${VEXA} AS vexa

# Vexa's image has layers of up to 790 MB, and Docker gives a registry 30 seconds to take one, which Cloudflare's doesn't
# manage. So its files are copied here in smaller layers, without what a bot never opens: the browsers it doesn't use, and
# the speaker detection library's parts for other systems and for graphics cards. test/e2e/image.test.ts compares the rest with Vexa's,
# file by file.
FROM scratch
COPY --from=vexa --exclude=usr/* --exclude=app/* --exclude=ms-playwright/* / /
COPY --from=vexa --exclude=lib/x86_64-linux-gnu --exclude=local/aws-cli /usr /usr
COPY --from=vexa /usr/local/aws-cli /usr/local/aws-cli
COPY --from=vexa /usr/lib/x86_64-linux-gnu /usr/lib/x86_64-linux-gnu
COPY --from=vexa --exclude=firefox-* --exclude=webkit-* --exclude=chromium_headless_shell-* /ms-playwright /ms-playwright
COPY --from=vexa \
  --exclude=**/onnxruntime-node/bin/napi-v*/darwin --exclude=**/onnxruntime-node/bin/napi-v*/win32 \
  --exclude=**/onnxruntime-node/bin/napi-v*/linux/arm64 \
  --exclude=**/onnxruntime-node/bin/**/libonnxruntime_providers_cuda.so \
  --exclude=**/onnxruntime-node/bin/**/libonnxruntime_providers_tensorrt.so \
  /app /app

# The settings of Vexa's image: a new release may change them, and then that test fails.
ARG VEXA
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    LANG=C.UTF-8 LC_ALL=C.UTF-8 DEBIAN_FRONTEND=noninteractive \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright DISPLAY=:99 NODE_ENV=production \
    VEXA_HF_CACHE=/opt/hf-cache HOME=/tmp VEXA_IMAGE_VERSION=${VEXA}
WORKDIR /app
USER 10002:10002

COPY redis-shim.mjs start.sh /cloudflare/

ENTRYPOINT ["/bin/bash", "/cloudflare/start.sh"]
