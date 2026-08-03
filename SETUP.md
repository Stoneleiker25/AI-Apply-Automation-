# Stone AI — Employee Setup Guide

## First Time Setup (do this once)

### Step 1 — Install Node.js
1. Go to **https://nodejs.org**
2. Download the **LTS** version
3. Run the installer — click Next through everything

### Step 2 — Get your project folder
Your manager (Stone) will send you a ZIP file of the project.
Unzip it to your Desktop or Documents folder.

### Step 3 — Add your OpenAI API key
1. Open the `.env` file in the project folder (right-click → Open with Notepad)
2. Replace the key with the one Stone gave you:
   ```
   OPENAI_API_KEY=sk-your-key-here
   ```
3. Save and close

### Step 4 — Run setup (one time only)
Double-click **INSTALL.bat**

Wait for it to finish. It will say "Setup Complete!" when done.

---

## Every Day — How to Start

Double-click **START.bat**

A black window will appear — that's the server running.
Open your browser and go to: **http://localhost:3000**

**Do NOT close the black window** while you're working. Closing it stops the server.

---

## How to Use

1. Type the **Client Name** (e.g. John Smith)
2. Fill in **Job Role** and **Location**
3. Fill in the **Client Profile** (citizenship, gender, etc.)
4. Upload the **client's resume** (each client has their own)
5. Select **Indeed** and/or **SimplyHired**
6. Choose **Max Jobs** (how many to apply to)
7. Click **Start Applying**

### First time for a new client
A Chrome window will open showing the Indeed login page.
**You sign in manually** for that client (using their Indeed account).
After login, the automation takes over.
Next time you run that client, it remembers the login — no sign-in needed.

---

## Tips

- Each client's resume is saved separately — uploading for one client does not affect others
- You can run **one client at a time** per computer
- Results are saved as JSON files in the project folder after each run
- If a job gets stuck on CAPTCHA, it skips it automatically
- Use the **Stop** button to cancel a run cleanly

---

## Troubleshooting

| Problem | Fix |
|---|---|
| "Already running!" error | Wait for current job to finish or restart the server |
| Black window closed by accident | Double-click START.bat again |
| Browser doesn't open | Make sure Chrome is installed |
| "Set your OpenAI key" error | Check your .env file has the correct key |
| Login keeps expiring | Sign in again when prompted |

## Desktop Agent (run the browser on YOUR computer)

The dashboard can drive Chrome on your own computer instead of the cloud, so
your Indeed session, cookies, and passwords never leave your machine.

1. On the server (Render dashboard → Environment): add `AGENT_TOKEN` set to a
   long random value (e.g. output of `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).
2. On your computer: add to `.env` in this folder:
   - `RENDER_URL=https://<your-app>.onrender.com`
   - `AGENT_TOKEN=<same value as on the server>`
   - `AGENT_NAME=<your name>` (optional)
3. Double-click `AGENT.bat`. The dashboard shows `agent: <your name>`.
4. Start a run with **Run On: My computer (agent)**. Chrome opens locally with
   a dedicated automation profile (`profiles/<client>` in this folder) — sign
   into Indeed there once and it persists on your machine.
5. Teammates can watch (view-only) via the dashboard's **Open Browser**.

Only logs, run status, metrics, results, and live-view frames are sent to the
server. Cookies, passwords, and the Chrome profile stay local.

## Multi-User (Phase 2)

Set `USERS` on the server (Render → Environment) to a JSON array:

    [{"user":"stone","password":"<pw>","agentToken":"<token1>","admin":true},
     {"user":"chris","password":"<pw>","agentToken":"<token2>"}]

- Each person logs into the dashboard with their own username/password and
  sees ONLY their own runs, logs, history, saved clients, and live view.
- Each person runs their own AGENT.bat with THEIR `agentToken` in their
  laptop's `.env` — their Chrome profile, cookies, and Indeed session stay
  on their machine and are invisible to everyone else.
- Multiple users can run automations at the same time (one desktop run per
  user; the cloud browser remains one-at-a-time).
- Admins additionally see a connected-agents overview and can stop any run.
- If `USERS` is not set, the server falls back to the single-user
  DASHBOARD_PASSWORD/AGENT_TOKEN behavior from Phase 1.
