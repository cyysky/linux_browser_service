# cdp-manage browser stack: real GUI Chrome on Xvfb + x11vnc, CDP on 127.0.0.1.
#
# Why stock Chrome and not Chromium / Chrome for Testing:
#   Client Hints brand order is a fingerprint. Stock Chrome reports
#   ['Chromium', 'Not.A/Brand', 'Google Chrome']; Chrome for Testing reports
#   ['Google Chrome', 'Chromium', 'Not_A Brand'] - the underscore is the
#   automation tell. Chromium-only images drop 'Google Chrome' entirely, which
#   is just as detectable. Sites that read Client Hints challenge those builds
#   where stock Chrome passes.
#
# Chrome version is an optional build ARG.
#   - unset (the default) installs whatever Google's repo currently offers. This
#     is what production actually runs: entrypoint.sh upgrades Chrome on every
#     start (CHROME_AUTO_UPDATE), so a build-time pin bought no stability at all
#     and only broke rebuilds once Google retired the pinned version - which is
#     exactly what happened to 158.0.8127.107-1.
#   - set it to pin an exact version. The build then fails loudly if that version
#     is gone from the repo, rather than silently installing something else.
ARG CHROME_VERSION=

FROM node:22-bookworm-slim

ARG CHROME_VERSION
ARG DEBIAN_FRONTEND=noninteractive

# One layer, and no ffmpeg: Xvfb's -fbdir writes the framebuffer as an XWD
# file that server.mjs reads directly and encodes to PNG with Node's zlib.
# ffmpeg measured +441 MB for that one endpoint; xwd was another subprocess.
# EGL/Vulkan userspace for hardware WebGL (CDP_GUI_HW_GPU=1). Without these the
# image has libgbm but NO system libEGL, so Chrome can only ever reach
# llvmpipe/SwiftShader - which is why 9222 reported webgl:false. ~90 MB.
# Installed unconditionally so the flag needs no rebuild to take effect;
# presence of the libraries changes nothing unless the flag is set.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libegl1 libegl-mesa0 libgles2 libgl1-mesa-dri mesa-vulkan-drivers \
 && rm -rf /var/lib/apt/lists/*

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl gnupg xvfb x11vnc fonts-liberation fonts-noto-cjk \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub \
      | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg \
 && echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] http://dl.google.com/linux/chrome/deb/ stable main" \
      > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update \
 && if [ -n "${CHROME_VERSION}" ]; then \
      apt-get install -y --no-install-recommends "google-chrome-stable=${CHROME_VERSION}"; \
    else \
      apt-get install -y --no-install-recommends google-chrome-stable; \
    fi \
 && rm -rf /var/lib/apt/lists/* /etc/apt/sources.list.d/google-chrome.list

# Run as a non-root user. The base image already ships `node` at uid/gid 1000,
# so create nothing: that uid is also the host's `server` user, which means the
# profile volume mounted from the host needs no ownership fixups.
RUN mkdir -p /profile /app /novnc \
 && chown -R node:node /profile /app

# noVNC core only. app/ (its own control-bar UI) is not needed: the mobile and
# desktop pages drive rfb.js directly. Vendor the ESM source from the distro
# package - the npm tarball is transpiled to CommonJS and would not load in a
# browser at all.
#
# server.mjs imports ./agent-api.mjs, so both must land in /app together or the
# import fails at startup. Copy them explicitly rather than COPY . so that a
# stray file in the service directory (a backup, a log, a local .env) cannot end
# up in the image.
COPY --chown=node:node novnc/ /novnc/
COPY --chown=node:node server.mjs agent-api.mjs /app/
COPY --chown=node:node public/ /app/public/
COPY --chown=node:node entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# Chrome's "Save password / address / card / passport?" bubbles sit outside the page, where
# the agent cannot reach them, and cover the live view. Managed policy turns those offers
# off in a way the profile cannot undo. Only save/autofill offers: page dialogs and site
# popups are untouched. Root-owned and read-only, as Chrome requires of policy files.
COPY chrome-policy.json /etc/opt/chrome/policies/managed/cdp-manage.json
# Chrome ignores a managed policy file that others can write, so make it read-only.
RUN chmod 444 /etc/opt/chrome/policies/managed/cdp-manage.json

# npm/yarn are build-time tools; nothing here installs packages at runtime
# (server.mjs is zero-dependency, Node built-ins only). Dropping them is pure
# saving and keeps the runtime image from carrying a package manager.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/yarn /usr/local/bin/yarnpkg \
           /opt/yarn* /usr/local/share/.cache 2>/dev/null; \
    npm --version >/dev/null 2>&1 && echo "npm still present" || echo "npm removed"

# Runs as root so entrypoint.sh can upgrade Chrome with apt on every start. The
# entrypoint then drops to `node` (setpriv) before it touches the profile, Xvfb,
# Chrome, x11vnc or server.mjs, so nothing root-owned lands in the profile volume.
# The apt source is kept (not deleted) because that upgrade needs it.
USER root
WORKDIR /app

ENV HOME=/home/node \
    DISPLAY=:95 \
    MGMT_NOVNC_DIR=/novnc \
    MGMT_FBFILE=/tmp/xvfb/Xvfb_screen0 \
    MGMT_DISPLAY_SIZE=1400x900

EXPOSE 9300
HEALTHCHECK --interval=20s --timeout=5s --start-period=45s --retries=3 \
  CMD curl -fsS http://127.0.0.1:9300/healthz || exit 1

ENTRYPOINT ["/entrypoint.sh"]
