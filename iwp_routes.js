// Routes for the Individual Work Plan (home option 3). See iwp.js.
//
// Status: draft -> exported (all filled + SSN, PDF downloaded)
//               -> sent (staff emailed the PDF to the admin)
//               -> approved (admin/CEO) -> transferred (handed to Apply)
// Editing an exported/sent/approved plan puts it back to draft: the PDF the
// admin approved would no longer match.
import fs from "fs";
import path from "path";
import * as iwp from "./iwp.js";

const DONE = ["exported", "sent", "approved", "transferred"];

export function mountIwp(app, { upload, dataOwner, canReport, sess, clientKey, db }) {
  const who = req => req.user.user;
  // Load a record the caller may see: their team's own, or any for admin/CEO.
  function get(req, res) {
    const rec = iwp.load(req.params.id);
    if (!rec || (rec.owner !== dataOwner(req.user) && !canReport(req.user))) {
      res.status(404).json({ error: "IWP not found" });
      return null;
    }
    return rec;
  }
  const view = ({ resumeText, ...rec }, ssnGiven = false) => ({
    ...rec,
    resume: rec.resume ? { originalName: rec.resume.originalName, pages: rec.resume.pages, uploadedAt: rec.resume.uploadedAt } : null,
    missing: iwp.missing(rec.values || {}, { ssnGiven }),
    summary: iwp.summary(rec),
  });
  // Merge the browser's form into the record; back to draft if a finished plan changed.
  function applyValues(req, rec, values) {
    if (!values || typeof values !== "object") return false;
    const clean = iwp.cleanValues(values);
    const changed = JSON.stringify(clean) !== JSON.stringify(iwp.cleanValues(rec.values || {}));
    rec.values = clean;
    if (changed && DONE.includes(rec.status)) {
      iwp.log(rec, who(req), "edited after " + rec.status + " - back to draft (export and send it again)");
      rec.status = "draft";
      rec.exportedAt = rec.sentAt = rec.approvedAt = rec.approvedBy = null;
    }
    return changed;
  }

  app.get("/iwp", (req, res) => res.sendFile(path.join(process.cwd(), "iwp.html"), { dotfiles: "allow" }));

  app.get("/api/iwp/schema", (req, res) => {
    res.json({ ...iwp.schema(), aiAvailable: iwp.aiAvailable(), enDefaults: iwp.enDefaults(), canApprove: canReport(req.user), user: req.user.user });
  });

  app.get("/api/iwp", (req, res) => {
    res.json({ plans: iwp.list(canReport(req.user) ? null : dataOwner(req.user)) });
  });

  app.post("/api/iwp", (req, res) => {
    const now = Date.now();
    const rec = {
      id: iwp.newId(), owner: dataOwner(req.user), createdBy: who(req), createdAt: now,
      status: "draft", values: iwp.cleanValues({ ...iwp.enDefaults(), lt_followup: "1" }), aiFilled: [], chat: [], log: [],
    };
    iwp.log(rec, who(req), "created");
    iwp.save(rec);
    res.json(view(rec));
  });

  app.get("/api/iwp/:id", (req, res) => {
    const rec = get(req, res); if (!rec) return;
    res.json(view(rec));
  });

  app.put("/api/iwp/:id", (req, res) => {
    const rec = get(req, res); if (!rec) return;
    const body = req.body || {};
    if (applyValues(req, rec, body.values)) iwp.save(rec);
    res.json(view(rec, !!body.ssnGiven));
  });

  app.delete("/api/iwp/:id", (req, res) => {
    const rec = get(req, res); if (!rec) return;
    if (rec.resume && rec.resume.file) { try { fs.unlinkSync(rec.resume.file); } catch {} }
    res.json({ deleted: iwp.remove(rec.id) });
  });

  // Save the Employment Network block as the team default for new plans.
  app.post("/api/iwp-en-defaults", (req, res) => {
    res.json({ enDefaults: iwp.saveEnDefaults(iwp.cleanValues((req.body || {}).values || {})) });
  });

  // --- Resume ---------------------------------------------------------------
  app.post("/api/iwp/:id/resume", upload.single("resume"), async (req, res) => {
    const rec = get(req, res);
    if (!rec) { if (req.file) try { fs.unlinkSync(req.file.path); } catch {} return; }
    if (!req.file) return res.status(400).json({ error: "No file" });
    const ext = path.extname(req.file.originalname).toLowerCase();
    if (![".pdf", ".txt"].includes(ext)) {
      try { fs.unlinkSync(req.file.path); } catch {}
      return res.status(400).json({ error: "Upload the resume as a PDF (or .txt). Word files: Save As PDF first." });
    }
    const dest = path.resolve("uploads", "iwp__" + rec.id + ext);
    if (rec.resume && rec.resume.file && rec.resume.file !== dest) { try { fs.unlinkSync(rec.resume.file); } catch {} }
    fs.renameSync(req.file.path, dest);
    let text = "", pages = null;
    try {
      if (ext === ".txt") text = fs.readFileSync(dest, "utf-8");
      else { const pp = (await import("pdf-parse")).default; const d = await pp(fs.readFileSync(dest)); text = d.text; pages = d.numpages; }
    } catch {}
    rec.resume = { file: dest, originalName: req.file.originalname, pages, uploadedAt: Date.now() };
    rec.resumeText = text.slice(0, 200000);
    iwp.log(rec, who(req), "resume uploaded: " + req.file.originalname + (pages ? " (" + pages + " page" + (pages === 1 ? "" : "s") + ")" : ""));
    iwp.save(rec);
    res.json(view(rec));
  });

  app.get("/api/iwp/:id/resume", (req, res) => {
    const rec = get(req, res); if (!rec) return;
    if (!rec.resume || !fs.existsSync(rec.resume.file)) return res.status(404).send("No resume uploaded.");
    res.download(rec.resume.file, rec.resume.originalName, { dotfiles: "allow" });
  });

  // Claude drafts the plan from the resume. Only EMPTY fields are filled -
  // anything already typed is kept.
  app.post("/api/iwp/:id/ai-fill", async (req, res) => {
    const rec = get(req, res); if (!rec) return;
    if (!iwp.aiAvailable()) return res.status(503).json({ error: "Claude is not set up on this server (no ANTHROPIC_API_KEY)." });
    if (!rec.resume) return res.status(400).json({ error: "Upload the resume first." });
    applyValues(req, rec, (req.body || {}).values);
    try {
      const found = await iwp.extractFromResume({ path: rec.resume.file, text: rec.resumeText || "" });
      const filledIds = [];
      for (const [id, v] of Object.entries(found)) {
        if (!v) continue;
        const cur = rec.values[id];
        if (cur != null && String(cur).trim() !== "") continue;
        rec.values[id] = v; filledIds.push(id);
      }
      rec.aiFilled = Array.from(new Set([...(rec.aiFilled || []), ...filledIds]));
      iwp.log(rec, who(req), "Claude filled " + filledIds.length + " field(s) from the resume");
      iwp.save(rec);
      res.json({ ...view(rec, !!(req.body || {}).ssnGiven), filled: filledIds });
    } catch (e) {
      console.error("[iwp ai-fill] " + e.message);
      res.status(500).json({ error: e.message });
    }
  });

  // The assistant asks for what is still missing and records the answers.
  app.post("/api/iwp/:id/assist", async (req, res) => {
    const rec = get(req, res); if (!rec) return;
    if (!iwp.aiAvailable()) return res.status(503).json({ error: "Claude is not set up on this server (no ANTHROPIC_API_KEY)." });
    const body = req.body || {};
    applyValues(req, rec, body.values);
    const msg = String(body.message || "").trim().slice(0, 4000);
    rec.chat = Array.isArray(rec.chat) ? rec.chat : [];
    // An SSN never goes to Claude and is never kept in the chat.
    if (iwp.looksLikeSSN(msg)) {
      iwp.save(rec);
      return res.json({ ...view(rec, !!body.ssnGiven), reply: "That looks like a Social Security Number. For privacy it is not sent to the AI or saved. Please have the person type it themselves into the SSN box on the form.", updates: {}, blocked: true });
    }
    if (msg) rec.chat.push({ role: "user", text: msg, t: Date.now(), who: who(req) });
    try {
      const r = await iwp.assist(rec.values, rec.chat, { ssnGiven: !!body.ssnGiven });
      for (const [id, v] of Object.entries(r.updates)) rec.values[id] = v;
      if (Object.keys(r.updates).length) iwp.log(rec, who(req), "assistant recorded: " + Object.keys(r.updates).join(", "));
      rec.chat.push({ role: "assistant", text: r.reply, t: Date.now() });
      rec.chat = rec.chat.slice(-60);
      iwp.save(rec);
      res.json({ ...view(rec, !!body.ssnGiven), reply: r.reply, updates: r.updates });
    } catch (e) {
      console.error("[iwp assist] " + e.message);
      iwp.save(rec);
      res.status(500).json({ error: e.message });
    }
  });

  // --- Export: the official SSA-1370, filled. Only when EVERYTHING is filled,
  // SSN included. The SSN is written into the PDF and nowhere else.
  app.post("/api/iwp/:id/export", async (req, res) => {
    const rec = get(req, res); if (!rec) return;
    const body = req.body || {};
    if (applyValues(req, rec, body.values)) iwp.save(rec);
    const ssn = iwp.normalizeSSN(body.ssn);
    const miss = iwp.missing(rec.values, { ssnGiven: !!ssn });
    if (!ssn) return res.status(400).json({ error: "Enter a valid 9-digit Social Security Number in the SSN box (typed by the person).", missing: miss });
    if (miss.length) return res.status(400).json({ error: miss.length + " item(s) still missing. Complete everything before exporting.", missing: miss });
    let pdf;
    try { pdf = await iwp.fillPdf(rec.values, ssn); }
    catch (e) { console.error("[iwp export] " + e.message); return res.status(500).json({ error: "Could not build the PDF: " + e.message }); }
    if (!DONE.includes(rec.status)) rec.status = "exported";
    rec.exportedAt = Date.now();
    iwp.log(rec, who(req), "exported SSA-1370 PDF");
    iwp.save(rec);
    const safe = String(rec.values.th_name || "client").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", 'attachment; filename="IWP_SSA-1370_' + safe + '.pdf"');
    res.setHeader("Cache-Control", "no-store");
    res.end(pdf);
  });

  // Staff emailed the exported PDF to the admin themselves.
  app.post("/api/iwp/:id/sent", (req, res) => {
    const rec = get(req, res); if (!rec) return;
    if (!DONE.includes(rec.status)) return res.status(400).json({ error: "Export the completed PDF first." });
    if (rec.status === "exported") rec.status = "sent";
    rec.sentAt = Date.now();
    iwp.log(rec, who(req), "marked as emailed to admin");
    iwp.save(rec);
    res.json(view(rec));
  });

  app.post("/api/iwp/:id/approve", (req, res) => {
    const rec = get(req, res); if (!rec) return;
    if (!canReport(req.user)) return res.status(403).json({ error: "Only an admin or the CEO can approve an IWP." });
    if (!["exported", "sent"].includes(rec.status)) return res.status(400).json({ error: "Only an exported IWP can be approved." });
    rec.status = "approved"; rec.approvedAt = Date.now(); rec.approvedBy = who(req);
    iwp.log(rec, who(req), "approved");
    iwp.save(rec);
    res.json(view(rec));
  });

  // Hand the approved plan + resume to Apply (option 1): saved as a client in
  // the same store the Apply page's Saved Clients use.
  app.post("/api/iwp/:id/transfer", async (req, res) => {
    const rec = get(req, res); if (!rec) return;
    if (!["approved", "transferred"].includes(rec.status)) return res.status(400).json({ error: "The admin must approve this IWP before it goes to Apply." });
    const name = String(rec.values.th_name || "").trim();
    if (!name) return res.status(400).json({ error: "The IWP has no client name." });
    if (!db.available()) return res.status(503).json({ error: "The client store is unavailable on this server." });
    const owner = dataOwner(req.user);
    const existing = db.getClient(owner, name);
    const fields = { ...((existing && existing.data) || {}), ...iwp.applyFields(rec.values) };
    if (!db.saveClient(owner, name, fields)) return res.status(500).json({ error: "Could not save the client." });
    if (rec.resume && fs.existsSync(rec.resume.file)) {
      const ext = path.extname(rec.resume.file).toLowerCase();
      const key = clientKey(name);
      const dest = path.resolve("uploads", owner + "__" + key + ext);
      // A resume of the other type would be found first by Apply - remove it.
      for (const other of [".pdf", ".txt"]) if (other !== ext) { try { fs.unlinkSync(path.resolve("uploads", owner + "__" + key + other)); } catch {} }
      fs.copyFileSync(rec.resume.file, dest);
      sess(req.user).clientResumes[key] = { path: dest, text: rec.resumeText || "", originalName: rec.resume.originalName };
    }
    rec.status = "transferred"; rec.transferredAt = Date.now();
    iwp.log(rec, who(req), "transferred to Apply as client \"" + name + "\"");
    iwp.save(rec);
    res.json({ ...view(rec), applyUrl: "/apply?client=" + encodeURIComponent(name) + "&iwp=" + rec.id });
  });
}
