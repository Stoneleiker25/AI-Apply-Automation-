// IWP (SSA-1370) rules, without a server or a real Claude call:
// the SSN is never kept or sent to Claude, nothing completes while anything
// is missing, the official PDF is filled in the right boxes, and the hand-off
// to Apply carries the client's details.
import fs from "fs";
import os from "os";
import path from "path";
import * as iwp from "./iwp.js";

let fails = 0;
const check = (n, c, x) => { console.log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

// --- SSN handling ---
check("valid SSN normalized", iwp.normalizeSSN("123456789") === "123-45-6789");
check("never-issued SSNs refused", ["000123456", "666123456", "912345678", "123004567", "123450000", "12345"].every(s => iwp.normalizeSSN(s) === null));
const cleaned = iwp.cleanValues({ ssn: "123-45-6789", th_street: "SSN 123-45-6789", th_name: "A B", th_zip: "78701-1234", bogus: "x", h1_start: "04/2025", en_model: "nonsense", wh_current: "yes" });
check("ssn field dropped", !("ssn" in cleaned));
check("SSN hidden in free text dropped", !("th_street" in cleaned));
check("ZIP+4 kept", cleaned.th_zip === "78701-1234");
check("unknown field dropped", !("bogus" in cleaned));
check("radio outside its options dropped", !("en_model" in cleaned));
check("checkbox normalized", cleaned.wh_current === "1");

// --- Completeness ---
const PARA_L = "Pat needs ongoing job coaching and a monthly check-in with the EN so that Pat can keep the job, ask for accommodations and move up.";
const full = iwp.cleanValues({
  en_name: "EN", en_address: "1 St", en_phone: "512-555-0100", en_model: "traditional",
  th_name: "Pat Doe", th_street: "1 Main", th_city: "Austin", th_state: "TX", th_zip: "78701", th_phone: "512-555-0199", target_roles: "Cashier, Stocker",
  disc_date: "2026-12-05", disc_modality: "face", disc_location: "Office", disc_duration: "1 hour", disc_interviewer: "Chris",
  wh_current: "1", h1_employer: "Shop", h1_title: "Cashier", h1_start: "01/06/2025", h1_end: "Present", h1_wage: "15", h1_hours: "30",
  goal_long: "Lead", exp_long: "no", sup_long_why: PARA_L,
  lt_followup: "1", lt_followup_why: "Monthly", svc_search: "1", svc_search_why: "Weekly job search", direct: "yes", coord: "no", terms_other: "no",
});
check("nothing missing once all filled + SSN", iwp.missing(full, { ssnGiven: true }).length === 0, iwp.missing(full, { ssnGiven: true }));
check("SSN alone keeps it incomplete", iwp.missing(full).map(m => m.id).join() === "ssn");
check("'Yes' needs its explanation", iwp.missing({ ...full, exp_long: "yes" }, { ssnGiven: true }).some(m => m.id === "exp_long_why"));
check("'No' to direct services needs providers", iwp.missing({ ...full, direct: "no" }, { ssnGiven: true }).some(m => m.id === "providers"));
check("mandatory follow-up must be ticked", iwp.missing({ ...full, lt_followup: "" }, { ssnGiven: true }).some(m => m.id === "lt_followup"));
check("a job row needs wage and hours", iwp.missing({ ...full, h1_wage: "" }, { ssnGiven: true }).some(m => m.id === "h1_wage"));
const noWork = { ...full, wh_current: "", h1_employer: "", h1_title: "", h1_start: "", h1_end: "", h1_wage: "", h1_hours: "" };
check("no work and no box ticked is missing", iwp.missing(noWork, { ssnGiven: true }).length > 0);
check("'No earnings' box covers an empty chart", iwp.missing({ ...noWork, wh_none: "1" }, { ssnGiven: true }).length === 0);

check("supports item 4 is a required paragraph", iwp.missing({ ...full, sup_long_why: "" }, { ssnGiven: true }).some(m => m.id === "sup_long_why" && m.problem === "missing"));
check("a one-word answer is not a paragraph", iwp.missing({ ...full, sup_long_why: "yes" }, { ssnGiven: true }).some(m => m.id === "sup_long_why" && /paragraph/.test(m.problem)));
const qs = iwp.nextQuestion({ ...full, sup_long_why: "" }, { ssnGiven: true });
check("supports question asks for a paragraph, no Yes/No buttons", /write a paragraph/.test(qs.text) && !qs.options && !/Please give Please/.test(qs.text), qs);

check("short-term goal items are not on the IWP", ["goal_short", "exp_short", "exp_short_why", "sup_short_why"].every(id => !iwp.fieldById(id)));
check("short-term boxes stay blank and are not required", !iwp.missing(full, { ssnGiven: true }).length);

// --- PDF ---
const pdf = await iwp.fillPdf(full, "123-45-6789");
const { PDFDocument } = await import("pdf-lib");
const form = (await PDFDocument.load(pdf)).getForm();
check("SSN written into the PDF", form.getTextField("ticketholder_ssn").getText() === "123-45-6789");
check("address composed", form.getTextField("ticketholder_address").getText() === "1 Main, Austin, TX 78701");
check("date as MM/DD/YYYY", form.getTextField("discussion_date").getText() === "12/05/2026");
check("business model ticked", form.getCheckBox("employment_model-1").isChecked() && !form.getCheckBox("employment_model-2").isChecked());
check("yes/no ticks the right box", form.getCheckBox("goals_achieve2-2").isChecked() && !form.getCheckBox("goals_achieve2-1").isChecked());
check("supports paragraph written and its Yes ticked", form.getTextField("goals_support2-1-1").getText() === PARA_L && form.getCheckBox("goals_support2-1").isChecked() && !form.getCheckBox("goals_support2-2").isChecked());
check("EN name and address are always Deaf Employment & Advocacy Firm", form.getTextField("en_name").getText() === "Deaf Employment & Advocacy Firm" && form.getTextField("employment_address").getText() === "2141 Country Brook Drive, Weatherford, Texas 76086");
check("job row filled", form.getTextField("history_employer1").getText() === "Shop" && form.getTextField("history_wage1").getText() === "$15" && form.getTextField("history_hours1").getText() === "30");

// --- Less typing: fixed EN, meeting defaults, fill meter ---
check("a typed EN name/address is ignored (fixed for every client)", !("en_name" in iwp.cleanValues({ en_name: "Other EN", en_address: "x" })));
const d0 = iwp.cleanValues(iwp.newPlanDefaults("nobody_" + Date.now()));
check("new plan starts with today, face to face, at the EN office", d0.disc_date === new Date().toISOString().slice(0, 10) && d0.disc_modality === "face" && /Weatherford/.test(d0.disc_location), d0);
check("new plan starts with the usual answers", d0.lt_followup === "1" && d0.direct === "yes" && d0.coord === "no" && d0.terms_other === "no");
const st = iwp.fillStats({ values: full, aiFilled: ["th_name", "th_city", "target_roles"], prefilled: ["disc_date", "disc_modality", "disc_location", "lt_followup", "direct", "coord", "terms_other"] });
check("fill meter counts what was filled for staff", st.auto >= 12 && st.left === 0 && st.pct > 0 && st.pct <= 100, st);

// --- SSN written by hand: PDF with the SSN box blank ---
const handForm = (await PDFDocument.load(await iwp.fillPdf(full, ""))).getForm();
check("hand-written SSN: box left blank, rest filled", handForm.getTextField("ticketholder_ssn").getText() === undefined && handForm.getTextField("ticketholder_name").getText() === "Pat Doe");

// --- Printed form: filled explanation boxes are visible and fit ---
{
  const { PDFName } = await import("pdf-lib");
  const long = "The Ticketholder will need help preparing a resume and practicing for interviews for a Warehouse Associate job, transportation to interviews, job coaching in the first role, and a monthly check-in with the EN to stay on track toward becoming a warehouse lead. ";
  const vv = { ...full, sup_long_why: long + long };
  const over = [];
  const f2 = (await PDFDocument.load(await iwp.fillPdf(vv, "", over))).getForm();
  const shown = n => f2.getTextField(n).acroField.getWidgets().every(w => { const F = w.dict.get(PDFName.of("F")); const x = F ? F.asNumber() : 0; return !(x & 2) && !(x & 32) && (x & 4); });
  check("filled explanation box is shown on the printed form (the form hides it by default)", shown("goals_support2-1-1"));
  const da = f2.getTextField("goals_support2-1-1").acroField.getDefaultAppearance() || "";
  check("long paragraph is set smaller so it fits its 3-line box", /(\d+(\.\d+)?) Tf/.test(da) && Number(da.match(/(\d+(?:\.\d+)?) Tf/)[1]) < 10 && over.length === 0, { da, over });
  const over2 = [];
  await iwp.fillPdf({ ...full, sup_long_why: long.repeat(12) }, "", over2);
  check("text too long even at the smallest size is reported, not cut off silently", over2.includes("sup_long_why"), over2);
}

check("a plain 9-digit DUNS is kept (not mistaken for an SSN)", iwp.cleanValues({ en_duns: "123456789" }).en_duns === "12-345-6789");
check("an SSN typed into the DUNS box is still refused", iwp.cleanValues({ en_duns: "123-45-6789" }).en_duns === undefined);

// --- Any text a person can type or paste still exports ---
{
  const un = [];
  const g = "Full\u2011time job \u2192 lead, \u2265 30 hours \u{1F44D}\u200b\twith \u201cday\u201d shifts";
  const f3 = (await PDFDocument.load(await iwp.fillPdf({ ...full, th_name: "Nguy\u1ec5n \u0141ukasz Jos\u00e9", goal_long: g }, "", [], { unprintable: un }))).getForm();
  check("names with accents export", f3.getTextField("ticketholder_name").getText() === "Nguyen Lukasz Jos\u00e9", f3.getTextField("ticketholder_name").getText());
  check("emoji, arrows, Word hyphens and tabs do not break the export", f3.getTextField("goals_long").getText() === "Full-time job -> lead, >= 30 hours  with \u201cday\u201d shifts" && un.length === 0, f3.getTextField("goals_long").getText());
  const un2 = [];
  await iwp.fillPdf({ ...full, th_name: "\u738b\u5c0f\u660e" }, "", [], { unprintable: un2 });
  check("letters the form cannot print are reported, never dropped silently", un2.includes("th_name"), un2);
  const ro = (await PDFDocument.load(await iwp.fillPdf(full, "***-**-6789", [], { readOnly: true }))).getForm();
  check("on-screen preview: read-only, only the last 4 of the SSN", ro.getFields().every(x => x.isReadOnly()) && ro.getTextField("ticketholder_ssn").getText() === "***-**-6789");
  const ex = (await PDFDocument.load(await iwp.fillPdf(full, "123-45-6789"))).getForm();
  check("preview and export fill the same boxes", ex.getFields().every(x => { const y = ro.getField(x.getName()); return x.getName() === "ticketholder_ssn" || (x.getText ? x.getText() === y.getText() : x.isChecked() === y.isChecked()); }));
}

// --- Hand-off to Apply ---
const a = iwp.applyFields(full);
check("Apply gets role + search", a.role === "Cashier" && a.searchQuery === "Cashier, Stocker");
check("Apply gets contact + location", a.phone === "512-555-0199" && a.address === "1 Main" && a.zip === "78701" && a.location === "Austin, TX");
check("Apply gets current job", a.currentlyEmployed === "yes" && a.currentEmployer === "Shop");
check("no SSN in the hand-off", !JSON.stringify(a).includes("123-45"));

// --- Claude calls (stand-in client) ---
const sent = [];
iwp._setClientForTest({ beta: { messages: { create: async req => {
  sent.push(JSON.stringify(req));
  const isExtract = req.system.includes("prepare Form SSA-1370");
  const out = isExtract
    ? { fields: [{ id: "th_name", value: "Pat Doe" }, { id: "th_street", value: "123-45-6789" }, { id: "ssn", value: "123-45-6789" }, { id: "h1_wage", value: "99" }] }
    : { fields: [{ id: "th_zip", value: "78701" }, { id: "ssn", value: "1" }] };
  return { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(out) }] };
} } } });
const tmp = path.join(os.tmpdir(), "iwp_test_resume_" + Date.now() + ".txt");
fs.writeFileSync(tmp, "Pat Doe\nCashier at Shop 2025-present");
const ex = await iwp.extractFromResume({ path: tmp, text: fs.readFileSync(tmp, "utf8") });
fs.unlinkSync(tmp);
check("extract keeps what the resume supports", ex.th_name === "Pat Doe");
check("extract drops SSN-looking values and the ssn field", !("th_street" in ex) && !("ssn" in ex));
check("extract never fills wages (asked instead)", !("h1_wage" in ex));
check("Sections 3 and 4 are not written from the resume", !/sup_long_why|goal_long|svc_search_why|exp_long/.test(sent[0]) && /Do not write the goals/.test(sent[0]));
const ans = await iwp.readAnswer({ th_name: "Pat Doe" }, ["th_zip"], "zip is 78701");
check("answer read into the asked field", ans.th_zip === "78701" && !("ssn" in ans));
check("what is sent to Claude has no ssn field listed", !sent.some(s => /- ssn: /.test(s)));


// --- Formats the form asks for ---
const t = iwp.cleanValues({ h1_start: "4/1/2025", h1_end: "current", h1_wage: "$15.50/hr", h1_hours: "40 hours a week", th_phone: "(512) 555 0199", th_state: "tx" });
check("dates tidied to MM/DD/YYYY", t.h1_start === "04/01/2025" && t.h1_end === "Present", t);
check("wage and hours tidied to numbers", t.h1_wage === "15.50" && t.h1_hours === "40", t);
check("phone tidied", t.th_phone === "512-555-0199" && t.th_state === "TX");
const monthOnly = iwp.missing({ ...full, h1_start: "04/2025" }, { ssnGiven: true });
check("month/year start date flagged: form needs the day", monthOnly.some(m => m.id === "h1_start" && /exact day/.test(m.problem)), monthOnly);
check("bad wage flagged", iwp.missing({ ...full, h1_wage: "lots" }, { ssnGiven: true }).some(m => m.id === "h1_wage" && /hourly wage/.test(m.problem)));
check("bad phone flagged", iwp.missing({ ...full, th_phone: "555-0199" }, { ssnGiven: true }).some(m => m.id === "th_phone"));
check("bad state flagged", iwp.missing({ ...full, th_state: "Texas" }, { ssnGiven: true }).some(m => m.id === "th_state"));
check("at least one short-term service needed", iwp.missing({ ...full, svc_search: "" }, { ssnGiven: true }).some(m => m.id === "svc_search"));

// --- Questions in form order ---
const q1 = iwp.nextQuestion({ ...full, th_street: "", th_zip: "" }, { ssnGiven: true });
check("asks street + ZIP together, with the form location", q1.ids.join() === "th_street,th_zip" && /Part One, item 2/.test(q1.text), q1);
const q2 = iwp.nextQuestion({ ...full, h1_wage: "", h1_hours: "" }, { ssnGiven: true });
check("asks Job 1's wage and hours by employer name", q2.ids.join() === "h1_wage,h1_hours" && /Shop/.test(q2.text) && /hourly wage/.test(q2.text), q2.text);
const q3 = iwp.nextQuestion({ ...full, coord: "" }, { ssnGiven: true });
check("yes/no question offers Yes/No buttons", q3.ids.join() === "coord" && q3.options && q3.options.length === 2, q3);
check("earlier items asked first", iwp.nextQuestion({ ...full, th_zip: "", coord: "" }, { ssnGiven: true }).ids[0] === "th_zip");
check("when only the SSN is left, says so", /SSN/.test(iwp.nextQuestion(full).text) && iwp.nextQuestion(full).ids.length === 0);

// --- Earnings boxes from the job chart ---
const e1 = iwp.deriveEarnings({ h1_employer: "A", h1_start: "04/01/2025", h1_end: "Present", h2_employer: "B", h2_start: "04/01/2024", h2_end: "03/31/2025" }, "2026-12-05");
check("current job -> currently working + 3/6, 6/12, 12/18", e1.wh_current === "1" && e1.wh_3of6 === "1" && e1.wh_6of12 === "1" && e1.wh_12of18 === "1" && e1.wh_none === "", e1);
const e2 = iwp.deriveEarnings({ h1_employer: "A", h1_start: "01/01/2026", h1_end: "03/31/2026" }, "2026-12-05");
check("3-month job ending in March -> none of 3/6, 6/12", e2.wh_current === "" && e2.wh_3of6 === "" && e2.wh_6of12 === "" && e2.wh_12of18 === "" && e2.wh_none === "", e2);
check("old job only -> no earnings in 18 months", iwp.deriveEarnings({ h1_employer: "A", h1_start: "01/01/2020", h1_end: "01/01/2021" }, "2026-12-05").wh_none === "1");
check("unreadable date -> not guessed", iwp.deriveEarnings({ h1_employer: "A", h1_start: "spring", h1_end: "Present" }, "2026-12-05") === null);

// --- Writing help (Sections 3 and 4) ---
const wsent = [];
iwp._setClientForTest({ beta: { messages: { create: async req => {
  wsent.push(req);
  return { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ text: "Pat would like to work as a cashier and later lead a team.", note: "" }) }] };
} } } });
const w = await iwp.writeHelp({ values: { ...full, th_name: "Pat Doe" }, id: "goal_long", words: "wants cashier then lead team", instruction: "longer" });
check("writing help returns the draft", w.text.startsWith("Pat would like"), w);
const wtext = wsent[0].messages[0].content[0].text;
check("writing help sends the staff words, the box, the facts and the request", /wants cashier then lead team/.test(wtext) && /long-term goal/.test(wtext) && /Pat Doe/.test(wtext) && /longer/i.test(wtext));
check("writing help tells Claude never to add facts", /NEVER add facts/.test(wsent[0].system));
check("writing help only for staff-written boxes", await iwp.writeHelp({ values: full, id: "th_name", words: "x" }).then(() => false, () => true));
check("writing help refuses an SSN", await iwp.writeHelp({ values: full, id: "goal_long", words: "ssn 123-45-6789" }).then(() => false, () => true) && wsent.length === 1);

console.log(fails ? "\n" + fails + " FAILED" : "\nALL PASSED");
process.exit(fails ? 1 : 0);
