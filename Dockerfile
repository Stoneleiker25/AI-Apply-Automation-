FROM mcr.microsoft.com/playwright:v1.59.1-noble

WORKDIR /app

COPY package*.json ./
RUN npm install

# automation.js launches with channel: "chrome", which requires real
# Google Chrome — the Playwright image only bundles Chromium.
RUN npx playwright install chrome

COPY . .

EXPOSE 3000

# The browser runs with headless: false, so it needs a virtual display.
# Start Xvfb in the background (it needs no xauth, unlike xvfb-run) and
# start the server immediately so Render's port scan sees PORT bound.
# Remove any stale lock/socket left by a killed Xvfb after a container
# restart, or the new Xvfb aborts with "Server is already active".
ENV DISPLAY=:99
CMD ["sh", "-c", "rm -f /tmp/.X99-lock /tmp/.X11-unix/X99; Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp & exec node server.js"]
