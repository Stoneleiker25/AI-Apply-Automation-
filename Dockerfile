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
CMD ["xvfb-run", "--auto-servernum", "node", "server.js"]
