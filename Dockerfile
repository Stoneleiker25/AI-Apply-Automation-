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

COPY . .

EXPOSE 3000

# The browser runs with headless: false, so it needs a virtual display.
# Start Xvfb in the background (it needs no xauth, unlike xvfb-run) and
# start the server immediately so Render's port scan sees PORT bound.
# Remove any stale lock/socket left by a killed Xvfb after a container
# restart, or the new Xvfb aborts with "Server is already active".
ENV DISPLAY=:99
CMD ["sh", "-c", "rm -f /tmp/.X99-lock /tmp/.X11-unix/X99; Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp & sleep 1; fluxbox -display :99 >/dev/null 2>&1 & x11vnc -display :99 -localhost -rfbport 5900 -forever -shared -nopw -quiet -loop >/dev/null 2>&1 & exec node server.js"]
