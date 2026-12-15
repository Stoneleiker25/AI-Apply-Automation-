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
  // Compare our copy of the form with the one at the SSA link: now, then daily.
  if (!process.env.IWP_SKIP_FORM_CHECK) {
    iwp.checkOfficialForm();
    setInterval(() => iwp.checkOfficialForm(), 24 * 3600 * 1000).unref();
  }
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
    fill: iwp.fillStats(rec),
  });
  // Merge the browser's form into the record; back to draft if a finished plan changed.
  function applyValues(req, rec, values) {
    if (!values || typeof values !== "object") return false;
    const clean = iwp.cleanValues(values);
    // Compare the answers themselves: empty boxes and field order don't count.
    const same = o => JSON.stringify(Object.keys(o).filter(k => o[k] !== "").sort().map(k => [k, o[k]]));
    const changed = same(clean) !== same(iwp.cleanValues(rec.values || {}));
    rec.values = clean;
    if (changed && DONE.includes(rec.status)) {
      iwp.log(rec, who(req), "edited after " + rec.status + " - back to draft (export and send it again)");
      rec.status = "draft";
      rec.exportedAt = rec.sentAt = rec.approvedAt = rec.approvedBy = null;
    }
    return changed;
  }

  app.get("/iwp", (req, res) => res.sendFile(path.join(process.cwd(), "iwp.html"), { dotfiles: "allow" }));

  // The filled form alone, in its own tab (beside the form). See iwp_view.html.
  app.get("/iwp/view", (req, res) => res.sendFile(path.join(process.cwd(), "iwp_view.html"), { dotfiles: "allow" }));

  app.get("/api/iwp/schema", (req, res) => {
    res.json({ ...iwp.schema(), aiAvailable: iwp.aiAvailable(), enDefaults: iwp.enDefaults(), formUrl: iwp.FORM_URL, formCheck: iwp.formCheckStatus(), canApprove: canReport(req.user), user: req.user.user });
  });

  app.get("/api/iwp", (req, res) => {
    res.json({ plans: iwp.list(canReport(req.user) ? null : dataOwner(req.user)) });
  });

  app.post("/api/iwp", (req, res) => {
    const now = Date.now();
    const start = iwp.cleanValues(iwp.newPlanDefaults(who(req)));
    const rec = {
      id: iwp.newId(), owner: dataOwner(req.user), createdBy: who(req), createdAt: now,
      status: "draft", values: iwp.cleanValues({ ...iwp.enDefaults(), ...start }), aiFilled: [],
      prefilled: Object.keys(start).filter(id => start[id]), chat: [], log: [],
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
    iwp.rememberStaff(who(req), rec.values);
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

  // Section 2, item 1 boxes worked out from the job chart: only when none is
  // ticked yet (force: replace them - the "Tick from the job chart" button).
  function applyEarnings(rec, force) {
    const wh = ["wh_current", "wh_none", "wh_3of6", "wh_6of12", "wh_12of18"];
    if (!force && ["wh_prior_month", ...wh].some(id => rec.values[id] === "1")) return [];
    const d = iwp.deriveEarnings(rec.values);
    if (!d) return [];
    const changed = [];
    for (const id of wh) if ((rec.values[id] || "") !== d[id]) { rec.values[id] = d[id]; changed.push(id); }
    return changed;
  }

  // Claude drafts the plan from the resume. Only EMPTY fields are filled -
  // anything already typed is kept.
  app.post("/api/iwp/:id/ai-fill", async (req, res) => {
    const rec = get(req, res); if (!rec) return;
    if (!iwp.aiAvailable()) return res.status(503).json({ error: "Claude is not set up on this server (no ANTHROPIC_API_KEY)." });
    if (!rec.resume) return res.status(400).json({ error: "Upload the resume first." });
    applyValues(req, rec, (req.body || {}).values);
    try {
      const found = await iwp.extractFromResume({ path: rec.resume.file, text: rec.resumeText || "" });
      // Section 2 boxes nobody has ticked yet are worked out from the chart below.
      const whUntouched = !Object.keys(rec.values).some(id => /^wh_/.test(id) && rec.values[id] === "1");
      const filledIds = [];
      for (const [id, v] of Object.entries(found)) {
        if (!v) continue;
        const cur = rec.values[id];
        if (cur != null && String(cur).trim() !== "") continue;
        rec.values[id] = v; filledIds.push(id);
      }
      if (whUntouched) for (const id of applyEarnings(rec, true)) if (rec.values[id] === "1") filledIds.push(id);
      rec.aiFilled = Array.from(new Set([...(rec.aiFilled || []), ...filledIds]));
      iwp.log(rec, who(req), "Claude filled " + filledIds.length + " field(s) from the resume");
      iwp.save(rec);
      res.json({ ...view(rec, !!(req.body || {}).ssnGiven), filled: Array.from(new Set(filledIds)) });
    } catch (e) {
      console.error("[iwp ai-fill] " + e.message);
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/iwp/:id/earnings", (req, res) => {
    const rec = get(req, res); if (!rec) return;
    applyValues(req, rec, (req.body || {}).values);
    if (!iwp.deriveEarnings(rec.values)) return res.status(400).json({ error: "Fill each job's start and end date first (MM/DD/YYYY, or Present)." });
    const changed = applyEarnings(rec, true);
    iwp.save(rec);
    res.json({ ...view(rec, !!(req.body || {}).ssnGiven), changed });
  });

  // The assistant. WHAT to ask is decided by iwp.nextQuestion() - the exact
  // missing items in form order. Claude only reads the typed answer.
  //   { message } a typed answer      { choice: {id, value} } a Yes/No button
  //   neither: just ask the next question
  // For the boxes the staff member writes (Sections 3 and 4) it works like a
  // writing assistant: their words become a professional draft (rec.draft)
  // that they change by chatting or with { revise: "longer"|"shorter"|"again" },
  // then put in the form with { accept: "draft" | "own" } (own = their words as typed).
  app.post("/api/iwp/:id/assist", async (req, res) => {
    const rec = get(req, res); if (!rec) return;
    const body = req.body || {};
    const ssnGiven = !!body.ssnGiven;
    applyValues(req, rec, body.values);
    const msg = String(body.message || "").trim().slice(0, 4000);
    rec.chat = Array.isArray(rec.chat) ? rec.chat : [];
    const asked = (rec.lastAsk && rec.lastAsk.ids) || [];
    const finish = (lead, updates) => {
      const q = iwp.nextQuestion(rec.values, { ssnGiven });
      rec.lastAsk = { ids: q.ids, t: Date.now() };
      const NL = String.fromCharCode(10);
      const writeHint = q.ids.length === 1 && iwp.isWriteField(q.ids[0]) ? NL + "Type it in your own words - rough notes are fine. I will write it up professionally for you to check before it goes in the form." : "";
      const reply = (lead ? lead + NL + NL : "") + q.text + writeHint + (q.total > 1 ? NL + "(" + q.total + " items left)" : "");
      rec.chat.push({ role: "assistant", text: reply, t: Date.now() });
      rec.chat = rec.chat.slice(-60);
      iwp.save(rec);
      res.json({ ...view(rec, ssnGiven), reply, updates: updates || {}, ask: q });
    };
    const label = id => { const f = iwp.fieldById(id) || {}; return f.label || id; };

    // Put the draft (or the staff member's own words) in the form.
    if (body.accept && rec.draft) {
      const d = rec.draft, text = body.accept === "own" ? d.words : d.text;
      const upd = iwp.cleanValues({ [d.id]: text });
      rec.draft = null;
      if (!Object.keys(upd).length) return finish("That text could not be used.", {});
      Object.assign(rec.values, upd);
      rec.chat.push({ role: "user", text: body.accept === "own" ? "Use my own words" : "Use this", t: Date.now(), who: who(req) });
      iwp.log(rec, who(req), "assistant recorded: " + d.id + (body.accept === "own" ? " (staff's own words)" : " (AI-written draft accepted)"));
      return finish("Added to \"" + label(d.id) + "\".", upd);
    }
    if (!msg && !body.revise && !body.choice) rec.draft = null;
    const named = ids => ids.map(id => { const f = iwp.fieldById(id) || {}; return f.hist ? f.label : (f.ask || f.label || id); }).join(", ");

    if (body.choice && body.choice.id) {
      const upd = iwp.cleanValues({ [body.choice.id]: body.choice.value });
      if (!Object.keys(upd).length) return res.status(400).json({ error: "That answer does not fit this question." });
      Object.assign(rec.values, upd);
      const f = iwp.fieldById(body.choice.id);
      rec.chat.push({ role: "user", text: (f && f.options ? (f.options.find(o => o[0] === upd[body.choice.id]) || [])[1] : null) || (upd[body.choice.id] === "yes" ? "Yes" : "No"), t: Date.now(), who: who(req) });
      iwp.log(rec, who(req), "assistant recorded: " + body.choice.id);
      return finish("Recorded.", upd);
    }
    if (!msg && !body.revise) return finish("", {});

    // An SSN never goes to Claude and is never kept in the chat.
    if (iwp.looksLikeSSN(msg)) {
      iwp.save(rec);
      return res.json({ ...view(rec, ssnGiven), reply: "That looks like a Social Security Number. For privacy it is not sent to the AI or saved. Please have the person type it themselves into the SSN box on the form.", updates: {}, blocked: true });
    }
    if (!iwp.aiAvailable()) return res.status(503).json({ error: "Claude is not set up on this server, so typed answers cannot be read. Fill the highlighted boxes instead." });
    // Writing help: a draft is open, or the box just asked is one staff write.
    const target = rec.draft ? rec.draft.id : (asked.length === 1 && iwp.isWriteField(asked[0]) ? asked[0] : null);
    if (target) {
      if (msg) rec.chat.push({ role: "user", text: msg, t: Date.now(), who: who(req) });
      else rec.chat.push({ role: "user", text: { longer: "Make it longer", shorter: "Make it shorter", again: "Try again" }[body.revise] || "Rewrite", t: Date.now(), who: who(req) });
      try {
        const words = rec.draft ? rec.draft.text : msg;
        const instruction = body.revise || (rec.draft ? msg : "polish");
        const out = await iwp.writeHelp({ values: rec.values, id: target, words, instruction });
        rec.draft = { id: target, text: out.text, words: rec.draft ? rec.draft.words : msg, t: Date.now() };
        const NL = String.fromCharCode(10);
        const reply = "Here is a version for \"" + label(target) + "\":" + NL + NL + out.text + (out.note ? NL + NL + "Note: " + out.note : "") +
          NL + NL + "Press \"Use this\", or tell me what to change (for example: longer, more formal, add that ...).";
        rec.chat.push({ role: "assistant", text: reply, t: Date.now() });
        rec.chat = rec.chat.slice(-60);
        iwp.log(rec, who(req), "writing help: " + target);
        iwp.save(rec);
        return res.json({ ...view(rec, ssnGiven), reply, updates: {}, draft: rec.draft, ask: { ids: [target] } });
      } catch (e) {
        console.error("[iwp write] " + e.message);
        iwp.save(rec);
        return res.status(500).json({ error: e.message });
      }
    }

    rec.chat.push({ role: "user", text: msg, t: Date.now(), who: who(req) });
    try {
      const updates = await iwp.readAnswer(rec.values, asked, msg);
      Object.assign(rec.values, updates);
      // A job date just answered: the Section 2 boxes follow the chart.
      const datesChanged = Object.keys(updates).some(id => /^h\d_(start|end)$/.test(id));
      for (const id of applyEarnings(rec, datesChanged)) updates[id] = rec.values[id];
      const got = Object.keys(updates);
      if (got.length) iwp.log(rec, who(req), "assistant recorded: " + got.join(", "));
      const still = asked.filter(id => iwp.missing(rec.values, { ssnGiven }).some(m => m.id === id));
      let lead = got.length ? "Recorded: " + named(got.filter(id => !/^wh_/.test(id))) + (got.some(id => /^wh_/.test(id)) ? " (and the Section 2 earnings boxes from the job chart)" : "") + "." : "";
      if (still.length && still.length === asked.length) lead = (lead ? lead + " " : "") + "I could not find " + named(still) + " in that answer.";
      finish(lead.trim(), updates);
    } catch (e) {
      console.error("[iwp assist] " + e.message);
      iwp.save(rec);
      res.status(500).json({ error: e.message });
    }
  });

  // Writing help for one box (the buttons under each Section 3/4 box). Returns
  // a draft only - the staff member decides whether to use it.
  app.post("/api/iwp/:id/write", async (req, res) => {
    const rec = get(req, res); if (!rec) return;
    const body = req.body || {};
    if (!iwp.aiAvailable()) return res.status(503).json({ error: "Claude is not set up on this server." });
    const words = String(body.words || "").trim();
    if (!words) return res.status(400).json({ error: "Type a few words in the box first - rough notes are fine." });
    applyValues(req, rec, body.values);
    try {
      const out = await iwp.writeHelp({ values: rec.values, id: body.id, words, instruction: body.mode || body.instruction });
      iwp.log(rec, who(req), "writing help: " + body.id);
      iwp.save(rec);
      res.json(out);
    } catch (e) {
      console.error("[iwp write] " + e.message);
      res.status(/Social Security|Section 3 and 4/.test(e.message) ? 400 : 500).json({ error: e.message });
    }
  });

  // The blank official form, for comparison with the export.
  app.get("/api/iwp-form/blank", (req, res) => {
    res.setHeader("Content-Disposition", 'inline; filename="form-ssa-1370.pdf"');
    res.sendFile(iwp.FORM_PATH, { dotfiles: "allow" });
  });

  // Boxes whose text would not come out right on the printed form.
  const printProblems = (overflow, unprintable) => [
    ...overflow.map(id => [id, "too long to fit its box on the printed form - shorten it (the Shorter button helps)"]),
    ...unprintable.map(id => [id, "has letters the form cannot print - type it in English letters"]),
  ].map(([id, problem]) => { const f = iwp.fieldById(id) || {}; return { id, label: f.label || id, ref: f.ref || "", problem }; });

  // --- See the full IWP on screen: the same filled form the export makes,
  // read-only, at any time (also while items are missing). Changes nothing on
  // the plan. The SSN is not sent here: only its last 4 digits, to show that
  // the box is filled.
  app.post("/api/iwp/:id/preview", async (req, res) => {
    const rec = get(req, res); if (!rec) return;
    const last4 = String((req.body || {}).ssnLast4 || "");
    const overflow = [], unprintable = [];
    let pdf;
    try { pdf = await iwp.fillPdf(rec.values, /^\d{4}$/.test(last4) ? "***-**-" + last4 : "", overflow, { unprintable, readOnly: true }); }
    catch (e) { console.error("[iwp preview] " + e.message); return res.status(500).json({ error: "Could not build the preview: " + e.message }); }
    res.json({ pdf: pdf.toString("base64"), missing: iwp.missing(rec.values, { ssnGiven: true }), problems: printProblems(overflow, unprintable) });
  });

  // --- Export: the official SSA-1370, filled. Final only when EVERYTHING is
  // filled. With { draft: true } it gives what is filled so far, at any time:
  // the file is named DRAFT and the plan's status does not move, so an
  // unfinished IWP still cannot be approved or sent to Apply.
  // The SSN is typed by the person (written into the PDF and nowhere else),
  // or - with { handSsn: true } - left blank on the PDF for them to write by
  // hand. Works at any step, including after it was sent to Apply.
  app.post("/api/iwp/:id/export", async (req, res) => {
    const rec = get(req, res); if (!rec) return;
    const body = req.body || {};
    if (applyValues(req, rec, body.values)) iwp.save(rec);
    const handSsn = body.handSsn === true;
    const ssn = handSsn ? "" : iwp.normalizeSSN(body.ssn);
    const miss = iwp.missing(rec.values, { ssnGiven: handSsn || !!ssn });
    const draft = body.draft === true;
    if (!handSsn && !ssn) return res.status(400).json({ error: "Enter a valid 9-digit Social Security Number in the SSN box (typed by the person), or download without it and write it by hand.", missing: miss });
    if (miss.length && !draft) return res.status(400).json({ error: miss.length + " item(s) still missing. Complete everything before exporting.", missing: miss });
    let pdf;
    const overflow = [], unprintable = [];
    try { pdf = await iwp.fillPdf(rec.values, ssn, overflow, { unprintable }); }
    catch (e) { console.error("[iwp export] " + e.message); return res.status(500).json({ error: "Could not build the PDF: " + e.message }); }
    // Never hand out a form with text cut off or letters missing in a box.
    const bad = printProblems(overflow, unprintable);
    if (bad.length && !draft) return res.status(400).json({ error: bad.length + " box(es) would not print right: " + bad.map(m => m.label + " (" + m.problem + ")").join("; ") + ". Fix them, then export again.", missing: bad });
    if (!draft) {
      if (!DONE.includes(rec.status)) rec.status = "exported";
      rec.exportedAt = Date.now();
    }
    iwp.log(rec, who(req), draft ? "exported a DRAFT PDF (" + miss.length + " item(s) missing)" : handSsn ? "exported SSA-1370 PDF (SSN box left blank, to be written by hand)" : "exported SSA-1370 PDF");
    iwp.save(rec);
    const safe = String(rec.values.th_name || "client").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", 'attachment; filename="' + (draft ? "DRAFT_" : "") + 'IWP_SSA-1370_' + safe + '.pdf"');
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
