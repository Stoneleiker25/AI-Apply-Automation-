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
