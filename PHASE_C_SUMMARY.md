# Phase C — Searchable Dropdowns & Agreement Handling

**Branch:** `phase-c-searchable-dropdowns` (not merged, not pushed, not deployed)
**`main`:** unchanged at `bf33195`, matching production

| Verification | Status |
|---|---|
| Fixture verification | **PASS** |
| Regression verification | **PASS** |
| Live verification | **BLOCKED** — external rate limiting |

Live verification is **pending external service recovery**, not a Phase C failure.

---

## Features implemented

### Searchable dropdowns

Eight families, each verified against markup shaped the way the real library
renders it:

| Family | What makes it hard |
|---|---|
| React Select | popup portalled to `<body>` |
| MUI Autocomplete | listbox in a popper outside the control |
| Ant Design | search input lives **inside the popup**, not the control |
| Select2 | separate search field, results in a portal |
| ARIA combobox | the control *is* the input |
| Async | options arrive after a request that cannot be timed |
| Virtualized | ~12 of 200 rows exist in the DOM at a time |
| Portal + long | portalled *and* long enough to require scrolling |

The sequence: resolve the value from the profile → open → find the search input
→ type → wait for the list to settle (not a sleep) → scroll if the option is
still absent → click by text with mouse events → **verify**.

**Matching priority:** exact → synonym (`USA`, `United States of America`) →
ISO code (`US`, `TX`) → safe prefix. There is deliberately **no "otherwise take
the first option"** branch — on a country list that is Afghanistan. An
unmatched list is left alone and reported.

### Agreement, consent, authorization, e-signature

Resolves **deterministically** — never via AI, never by option order.

Recognised: `I agree` · `I consent` · `Yes, I agree to sign electronically` ·
`Electronic signature` · `Electronic consent` · `Accept` · `Accept Terms` ·
`Accept & Continue` · `I authorize` · `I acknowledge` · `I certify` ·
`I attest` · `I understand` · `I confirm` · `I have read and agree` ·
`I have reviewed and agree` · `Privacy Policy` · `Electronic Records` ·
`Terms and Conditions` · `Disclosures`

Control types: **radio buttons, checkboxes, toggle switches, modern UI controls**
(including components whose real input is hidden behind a styled label).

**Never selected automatically:** `No` · `Decline` · `Reject` · `Cancel` ·
`I do not consent` · `I disagree` · `I do not authorize` ·
`I do not acknowledge` · `I do not accept` — unless the applicant profile
explicitly requires it.

---

## Regression suites (13, all passing)

| Suite | Covers |
|---|---|
| `phasec_agreement_probe.mjs` | **520 cases** — 26 wordings × 10 option pairs × both orders, plus radios/checkboxes/switch/modern component on a form |
| `phasec_dropdown_probe.mjs` | 8 dropdown families; matching priority; wanted option buried deep so position cannot pass by accident |
| `phasec_regression_probe.mjs` | never-by-position; verify-before-continue; leave unknown controls alone; location vs state |
| `phaseb_esign_probe.mjs` | agreement checkboxes, agreement radios, typed signature, date; marketing opt-in untouched |
| `phaseb_selfid_probe.mjs` | gender/race/veteran/disability from profile only |
| `phaseb_highstakes_probe.mjs` | work auth, sponsorship, age, criminal, drug, education, licences, employment status, job source |
| `phaseb_answer_quality_probe.mjs` | age thresholds, country code |
| `phaseb_dryrun_probe.mjs` | five submit interlocks — 0 clicks dry-run, 3 live |
| `phaseb_surface_probe.mjs` | 42 checks — apply-surface resolution, analytics-frame rejection |
| `phaseb_probe.mjs` | Phase B dynamic forms |
| `conditional_probe.mjs`, `form_engine_probe.mjs`, `combobox_probe.mjs` | earlier phases, unregressed |

The 520-case agreement suite is **permanent**. Both option orders are always
tested, because a position-based pick passes half the time by luck — which is
exactly how the original `Decline` bug hid.

---

## Defects found and fixed during Phase C

**Verification proved harder than selection.** Three bugs, each caught by a
fixture rather than by reading the code:

1. **The search input cannot be read back as the answer.** We type the wanted
   value into it, so a widget that shows options and silently refuses to commit
   reported *success*.
2. **`aria-expanded` is advisory.** Two widgets set it on open and never reset
   it, making every correct selection read as a failure.
3. **The popup check must be per control.** A document-wide "is anything open"
   is answered by any other widget on the page — it zeroed the handled count for
   four correct selections.

Also: a shared search-input marker made every control after the first type into
the first input on the page (a State box held a country); a scroll budget capped
at the call site stopped a 200-row list at row 100, just short of the United
States.

**Found on real SimplyHired forms:**

- `City, state` matched the state rule → searched "Texas" → selected
  **"Texas City, TX"**. Now resolves to the profile location.
- `I consent / I do not consent` → **"I do not consent"**. The rule needed an
  agreement noun; here the verb is in the *options*. Now recognised from the
  option pair, order-independent.

**Found by the agreement suite itself:**

- 144 of 520 cases fell through to the **AI** on questions that must always be
  affirmative.
- A `Continue`/`Cancel` pair matched neither list and selected **Cancel**
  whenever it came first.
- **Toggle switches were not handled at all** — a `<div role="switch">` has no
  input. And once added, `closest("div")` returned the switch *itself*, which
  has no text, so its wording was always empty.
- The checkbox and radio paths had **drifted into two keyword lists**; the
  checkbox list was missing `attest`, `disclosure`, `records`, `reviewed`.
- Matching bare document names initially over-reached and treated *"how many
  years have you worked under an electronic records system?"* as consent.

---

## Remaining limitations

- **Multi-select** questions are not handled (Indeed renders these as
  `multi-select-question-label`). Out of scope for Phase C.
- **Date pickers / calendars** are not handled (`date-question-input`,
  `MM/DD/YYYY`). Out of scope for Phase C.
- **Required text questions with no resolvable label** — Indeed sometimes emits
  `text-question-input` with only a `q_<hash>` name and no label text. The
  engine cannot see the question, so it cannot answer it. Unclassified;
  observed once.
- Dropdown handling adds latency on long virtualized lists (scrolling a
  200-row country list). Bounded and exits early once the option appears.

---

## Outstanding live verification

Both discovery sources began rate-limiting the verification profile during this
phase:

- **Indeed Easy Apply** — the Apply click reaches
  `smartapply.indeed.com/.../preloadresumeapply` but never resolves into a form
  (0 of 2 opened, 40s watch). Earlier the same day the same profile resolved
  that handoff in **0–2 seconds**.
- **SimplyHired Quick Apply** — recovered briefly (18 Quick Apply, 2/2 opened),
  then degraded to `NOT_APPLICATION_PAGE` on all attempts.

The engine handles this **correctly** — it reports `NO_APPLICATION_SURFACE` /
`LEFT_APPLICATION_FLOW` and stops, rather than driving a non-application page.
That behaviour is itself a Phase B fix working.

**What is outstanding:** live *after* evidence for the agreement and dropdown
fixes. The *before* evidence is live and real — the `I do not consent` and
`Texas City, TX` defects were both found on real SimplyHired forms.

To re-run when services recover:

```bash
PHASEB_TARGET=4 PHASEB_PER_SESSION=4 \
  PHASEB_SEARCHES="warehouse associate|store associate" \
  PHASEB_RESUME="uploads/Stone Leiker Resume 2026.pdf" \
  node phaseb_final_verification.mjs
```

Then check the log for `? ` / `= ` pairs on agreement and dropdown questions.

Also still outstanding from Phase B: the **30-application verification** reached
10 applications with none through to the submit screen before throttling began.

---

## Commits

| | |
|---|---|
| `ed1ea0d` | Phase C: searchable dropdowns that open, search, scroll and verify |
| `238c396` | Two defects found on real SimplyHired forms during Phase C verification |
| `c3027f1` | Agreements and consent: affirmative always, negative never |
| `<this>` | Bare document names; permanent 520-case suite |
