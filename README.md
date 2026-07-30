# AI Application Automation

Auto-apply to Indeed jobs using Playwright + OpenAI.

## Setup

```bash
# 1. Install dependencies
npm install

# 2. Install browser for Playwright
npx playwright install chromium

# 3. Copy env file and add your REAL OpenAI key
cp .env.example .env
# Then edit .env and paste your key

# 4. Edit clients.json with your clients

# 5. Run
npm start
```

## Config (top of index.js)

- `MAX_JOBS_PER_CLIENT` — how many jobs to apply per client (start with 5, go up to 50)
- `MIN_DELAY_MS` / `MAX_DELAY_MS` — random wait between jobs (don't go below 5000ms)

## Results

After each run, a `results_TIMESTAMP.json` file is saved with the status of every application.

## Important

- Start with `MAX_JOBS_PER_CLIENT = 5` to test
- Watch the browser window to see what's happening
- Many Indeed jobs redirect to company sites — those need manual apply
- Don't run too fast or Indeed will block you
