FROM mcr.microsoft.com/playwright:v1.59.1-noble

WORKDIR /app

COPY package*.json ./
RUN npm install

# automation.js launches with channel: "chrome", which requires real
# Google Chrome — the Playwright image only bundles Chromium.
RUN npx playwright install chrome

# Live browser viewer: x11vnc exposes the Xvfb display over VNC (bound to
# localhost only; the Node server bridges it to an authenticated WebSocket).
# fluxbox gives 2FA/OAuth popup windows focus and stacking — without a
# window manager the user cannot type into them through the viewer.
RUN apt-get update && apt-get install -y --no-install-recommends x11vnc fluxbox \
    && rm -rf /var/lib/apt/lists/*

# Fluxbox: always give focus to newly created windows (Google/Indeed OAuth,
# 2FA and CAPTCHA popups) and hide the taskbar so it never covers content.
RUN mkdir -p /root/.fluxbox && printf 'session.screen0.focusNewWindows: true\nsession.screen0.toolbar.visible: false\n' > /root/.fluxbox/init

COPY . .

EXPOSE 3000

# The browser runs with headless: false, so it needs a virtual display.
# Start Xvfb in the background (it needs no xauth, unlike xvfb-run) and
# start the server immediately so Render's port scan sees PORT bound.
# Remove any stale lock/socket left by a killed Xvfb after a container
# restart, or the new Xvfb aborts with "Server is already active".
ENV DISPLAY=:99
# Virtual screen size. Smaller than full HD so the live viewer streams fewer
# pixels (smoother) and the robot's Chrome fills it edge to edge (it opens at
# this size - see automation.js). server.js uses the same value for workers.
ENV SCREEN_SIZE=1440x900
# x11vnc flags:
#   -xkb -add_keysyms  correct keysym->keycode mapping for shifted keys
#                      (@ ! # $ % ...) and add any keysym missing from the
#                      Xvfb keymap on the fly, so passwords type exactly
#   -clear_mods        release stuck Shift/Ctrl/Alt left from a dead client
#   -skip_dups         drop duplicate key events from laggy links
#   -noxrecord         disable XRECORD scroll detection (stalls with Chrome)
#   -wait 5 -defer 5   poll/coalesce at 5ms instead of ~20-30ms defaults:
#                      higher frame rate + lower input latency (-nap still
#                      idles the poller when nothing changes)
CMD ["sh", "-c", "rm -f /tmp/.X99-lock /tmp/.X11-unix/X99; Xvfb :99 -screen 0 ${SCREEN_SIZE}x24 -nolisten tcp & sleep 1; fluxbox -display :99 >/dev/null 2>&1 & x11vnc -display :99 -localhost -rfbport 5900 -forever -shared -nopw -quiet -loop -xkb -add_keysyms -clear_mods -skip_dups -noxrecord -wait 5 -defer 5 >/dev/null 2>&1 & exec node --experimental-sqlite server.js"]
