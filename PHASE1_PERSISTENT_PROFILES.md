# Phase 1 — Persistent Chrome Profiles on Render

**Scope:** profile persistence only. No queue, no extra workers, no second image.
**Code changed:** `server.js` boot diagnostic only. `automation.js`, `agent.js`, the viewer, the dashboard UI, Save & Close and resume handling are untouched.

---

## 1. Does Render support persistent disks for this service?

**Yes.**

| Check | Finding |
|---|---|
| Service type | Web Service (Docker) |
| Instance memory | **2048 MB**, read from the container's own cgroup (`/sys/fs/cgroup/memory.max` via `/api/health`) |
| Tier that means | **Standard — a paid instance** (Free/Starter are 512 MB) |
| Render disk support | Paid web service, private service, or background worker. **Not** free instances |
| Verdict | **Supported. Proceed.** |

Disk cost: **$0.25 / GB / month**, prorated.

Sources: [Render — Persistent Disks](https://render.com/docs/disks), [Render — Pricing](https://render.com/pricing), [Render — Instance Types](https://render.com/docs/compute-plans)

---

## 2. Why this needs no code change

`automation.js` puts every Chrome profile under `<cwd>/profiles`:

```js
function getProfileDir(n){
  const s = (n || "default").replace(/[^a-zA-Z0-9]/g, "_").toLowerCase();
  const b = path.join(process.cwd(), "profiles");
  if (!fs.existsSync(b)) fs.mkdirSync(b, { recursive: true });
  return path.join(b, s);
}
```

The Dockerfile sets `WORKDIR /app`, so at runtime that path is exactly **`/app/profiles`**.

Mounting the disk there means the engine writes to the disk without knowing it exists. It also already creates the directory if missing, so an empty disk works on first boot.

**Do not** change `getProfileDir`. The mount does the work.

---

## 3. Exact steps (Render dashboard)

These must be done by you — I have no Render API key, and the service is dashboard-managed (there is no `render.yaml` in the repo).

1. Render Dashboard → your service (`ai-apply-automation-lhjs`)
2. **Settings → Disks → Add Disk**
3. Fill in:
   - **Name:** `profiles`
   - **Mount Path:** `/app/profiles`   ← must be exact
   - **Size:** `10 GB`
4. Save. Render restarts the service and attaches the disk.

### Why 10 GB

Measured from the real profiles on this machine:

| Profile | Size |
|---|---|
| radio_test (heavily used) | 264 MB |
| sh_probe | 155 MB |
| stone_leiker | 151 MB |
| stone | 124 MB |
| typical | ~100–155 MB |

Budget ~250 MB per customer including cache growth → 10 GB comfortably holds ~40 customers, and costs **$2.50/month**.

**Disks can only be grown, never shrunk**, so start at 10 GB rather than over-provisioning.

---

## 4. Trade-offs you are accepting

Both are documented Render behaviours, and both are acceptable for Phase 1 — but they matter later:

1. **No horizontal scaling.** A service with a disk cannot run multiple instances. This service is single-instance today, so nothing is lost now. It *does* mean the API server cannot be scaled to 2+ replicas while it owns the disk — which is exactly why the scaling plan moves *workers* off Render and keeps the API server separate from browser state.
2. **No zero-downtime deploys.** Render stops the old instance before starting the new one, so deploys briefly interrupt the service. For a single-operator automation tool this is a non-issue; it would matter for a customer-facing API.

---

## 5. Verification

### Automatic (added in this commit)

The server now reports profile storage at boot:

```
  Profiles: /app/profiles
  Storage : persistent disk (mounted) | writable: yes | existing profiles: 3
```

It detects a real mount by checking `/proc/mounts` for the exact mount point. If the disk is missing or mounted at the wrong path you get, loudly:

```
  Storage : container filesystem (EPHEMERAL) | writable: yes | existing profiles: 0
  WARNING : no disk mounted at /app/profiles - Indeed logins will be lost on every deploy/restart.
```

Confirmed locally (Windows, no disk): correctly reports `container filesystem (EPHEMERAL) | writable: yes | existing profiles: 18`.

### Manual, after adding the disk

1. **Mount is live** — Render logs show `Storage : persistent disk (mounted)`.
2. **Login survives a restart**
   - Run once; sign in to Indeed through the live viewer when prompted.
   - Render → **Manual Deploy → Restart service**.
   - Start another run for the **same client name**.
   - Expect `Saved session for <Name>` and `Logged in with saved session.` — **not** `New profile for <Name>`.
3. **Cookies persist** — the run reaches `myjobs.indeed.com` without redirecting to `secure.indeed.com/auth`.
4. **Survives a deploy** — push any commit, then repeat step 2. Profiles must still be listed.
5. **SimplyHired unaffected** — a SimplyHired-only run still goes `simplyhired.com/ → search → job → Quick Apply → smartapply.indeed.com`.

The profile directory name is derived from the **client name** (`getProfileDir`), so sessions persist per client. Use the same client name to get the same session.

---

## 6. What Phase 1 does *not* fix

Be aware of these; they are Phase 3 work, not defects:

- **Uploaded resumes.** Files land in `uploads/`, but the *mapping* (`S.clientResumes`) lives in an in-memory `Map`, so it is lost on restart even with a disk. The resume must be re-uploaded after a restart. Mounting `uploads/` alone would not fix it — the index has to move to durable storage.
- **Run state / logs / history** are in-memory for the same reason.
- **Chrome cache growth.** Profiles grow unboundedly. At ~40 customers on 10 GB, add periodic cache pruning (`Cache`, `Code Cache`, `GPUCache` inside each profile) — do not delete `Cookies`, `Login Data` or `Local Storage`.

---

## 7. Summary

| Item | Result |
|---|---|
| Render supports disks here | **Yes** — paid Standard instance |
| Mount path | `/app/profiles` |
| Size / cost | 10 GB / **$2.50 per month** |
| Code changes to engine | **none** |
| Files changed | `server.js` (boot diagnostic), this document |
| Action required from you | Add the disk in the Render dashboard (§3) |
