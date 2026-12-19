# Scholarship Test — Testbook Global

Landing page, test engine and anti-cheat for the scholarship test. The current
sitting is **Wednesday 16 December 2026, 6:00–11:30 PM IST**, with results on
**Saturday 19 December at 12:00 PM IST**. It ran once before, on 18 October
2026; see "One attempt per student, per test" for how the two are kept apart.

* Top 3 → 100% scholarship (free programme)
* Ranks 4–10 → ₹50,000 off

| File | What it is |
|---|---|
| `scholarship.html` | The whole student-facing portal: landing, countdown, registration, instructions, test engine, result. Single file, no build step. |
| `gc_scholarship_questions.json` | **The live question paper** — 30 nursing MCQs with answers and explanations. Source of truth; edit here and re-import. |
| `gc_scholarship_questions_template.csv` | CSV import format, if you prefer a spreadsheet to JSON. |
| `gc_scholarship_build_demo.py` | Regenerates the dry-run page from the live one. |
| `gc_scholarship_api.ts` | Source of the `scholarship-api` Edge Function — the whole server half: scoring, the one-attempt rule, the window. Deployed copy of record. |
| `gc-admin.html` | **Admin dashboard**, served at `/gc-admin`. Leaderboard, every registration, tie groups, CSV and Excel export. Key-gated. |
| `testbook_global_logo.png` | Brand logo, white field flood-filled out to transparency. |
| `gc_bg_desktop.jpg` / `gc_bg_mobile.jpg` | Hero backgrounds, served at ~34% opacity under a white scrim. |

Backend lives in Supabase project `uxdrldreaockdloqvojs`:
Edge Function **`scholarship-api`** plus the `scholarship_*` tables and views.

---

## Why the answer key is not in the page

The browser never receives `correct_index`. `scholarship-api` builds each
paper with an explicit column list that omits it, and scoring happens
server-side in `finalise()`. Every `scholarship_*` table has RLS enabled with
**no policies**, and the `anon` role has had its grants revoked, so the anon
key embedded in the HTML can read nothing at all. The only way in is the Edge
Function, which runs as the service role.

This matters because the prize is a free course. If the key shipped with the
page, View Source would be worth ₹1,00,000+.

---

## Leaving the test ends the attempt

Up to the moment **Begin test** is pressed, nothing exists: a student can open
the instructions, press Back, and walk in again freely. No attempt row is
created until they begin.

After that, **refreshing or leaving the test submits the paper**. This closes
the obvious hole in the strike rule — without it, a refresh would shake off
accumulated strikes and hand back a clean slate. It works in two places so a
missed browser event cannot defeat it:

* the page fires a `keepalive` submit on `pagehide`, and catches the back
  button via `popstate`;
* `start` refuses to resume an attempt that is already open, closing it out
  with whatever was autosaved.

Answers autosave continuously, so what a student loses by leaving is the
remaining time, not the work. **The trade-off is real and worth knowing:** a
browser that reloads on its own — a crash, or an aggressive mobile OS killing
a backgrounded tab — ends that student's attempt. The `pagehide` handler
ignores back/forward-cache events precisely so an ordinary app switch does
not trigger it, but a genuine reload is indistinguishable from a deliberate
one and is treated as leaving.

## Registration is open from the moment you share the link

Registration does not wait for test day. Anyone landing on the page can enter
their name and number straight away, which is the point — the lead is captured
on first visit, days before anyone sits anything. The confirmation then states
the start time, the duration and pushes the WhatsApp community.

What waits for test day is only the Start Test button, and the server enforces
that: `start` returns `not_open` until 2:00 PM on 18 October regardless of what
the page shows.

## The dry run

> **The dry run is live again** for the 16 December sitting, at
> `/scholarship-edom`. `demo_enabled` is `'true'` and `demo_key` was rotated
> when it was revived, so the key shared before October no longer opens
> anything. Set `demo_enabled` back to `'false'` on test day.

`scholarship-edom.html` is the rehearsal page. It is **generated** from
the live page rather than maintained by hand, so it always exercises exactly
the code students will get:

```bash
python3 gc_scholarship_build_demo.py     # after any change to the live page
```

It differs in three ways and no others: a standing purple banner, a Start Test
button that ignores the countdown, and a demo key carried on every API call.

The key is what actually opens the paper. It is verified **server-side**
against `scholarship_config.demo_key` — the page only presents it, so the
window check cannot be bypassed by editing the page. Everything a demo caller
creates is flagged `is_demo` and filtered out of `scholarship_results`,
`scholarship_tie_groups` and `scholarship_lead_export`, so a rehearsal can
never reach the leaderboard, the CRM or the integrity review: all four views
-- `scholarship_lead_export`, `scholarship_results`, `scholarship_tie_groups`
and `scholarship_integrity` -- exclude them. Note what this does and does not
mean: a rehearsal still **writes rows** to `scholarship_leads`,
`scholarship_attempts` and `scholarship_events`. They are tagged and invisible
to everything you report from, not absent. `delete from scholarship_leads where
is_demo;` removes them whenever you want. Demo attempts are also repeatable: the
one-attempt rule holds absolutely for real students *within a test*, but a demo
attempt is cleared and re-run so the team can go round more than once.

## The admin dashboard

`gc-admin.html` is the whole operator surface, gated on `admin_key` from
config. It reads two endpoints: `admin` for everything on the page, and
`admin_answersheet` for one student's paper.

**Picking a sitting.** The session dropdown in the top bar drives the whole
page. `test_session` in config has already moved to December, so without it
October's 623 papers would be unreachable. The views behind the dropdown
(`*_all`, `scholarship_question_stats` and friends) carry `test_session` as a
column instead of filtering to the current one; `scholarship_results`,
`scholarship_ranks` and `scholarship_integrity` are deliberately left alone,
because the student-facing result path reads them and must stay pinned to the
current test.

**What each tab shows**

| Tab | Source | Notes |
|---|---|---|
| Leaderboard | `scholarship_results_all` | Rank, marks breakdown, band, time, strikes |
| Marks breakdown | aggregates | Where the marks went, score histogram, subject and difficulty accuracy, hardest questions |
| Question analysis | `scholarship_question_stats` | Per question: % correct, % skipped, counts. Sortable, exports to CSV/Excel |
| Answersheets | `scholarship_answersheet` | One student's paper, question by question |
| All registrations | `scholarship_lead_export` | The CRM list |
| Integrity | `scholarship_integrity_all` | Strikes, tab switches, clipboard and devtools attempts, shared devices |
| Tie groups | `scholarship_tie_groups` | Lucky-draw positions |

Clicking any row that carries a mobile number opens that student's answersheet.

### How an answer is resolved back to an option

Options are shuffled per attempt, so a stored answer is an index into the
**displayed** order. `option_order[question_id][answer]` maps it back to the
original index, which is what `correct_index` is numbered against. This is the
same arithmetic `finalise()` uses to mark the paper, re-expressed in SQL in
`scholarship_answer_facts`, and it reproduces the stored `correct_count`,
`wrong_count`, `unanswered_count` and `score` exactly for all 573 papers that
were marked online.

### Papers with no per-question record

Fifty of October's attempts carry `submit_reason = 'offline_proctored'`: their
score was entered from a supervised offline sitting and their per-question
counts are `NULL`. Whatever sits in their `answers` column does not reconstruct
to that score, so **nothing may present a breakdown for them**. The guard is
`marked_online` (`correct_count is not null`) in `scholarship_answer_facts`:
every analytics view filters on it, and `admin_answersheet` returns
`marked_online: false` with a plain explanation rather than a reconstructed
sheet. A student must never be shown marks they did not earn, and an operator
must never be shown a breakdown that contradicts the official score.

If a future sitting is marked offline the same way, this keeps working with no
change — but any new analytics must filter on `marked_online` too.

## Swapping the question bank between sittings

The paper lives in `scholarship_questions`, and `buildPaper` draws from the
rows where `active` is true. To put a new paper in:

```sql
update scholarship_questions set active = false where active;
-- then insert the new set with active = true
```

**Never delete the old rows.** `scholarship_attempts.question_ids` points at
them by id, so deleting a retired question destroys the answersheet, the
question analysis and the leaderboard of every sitting that used it. Retiring
by flag costs nothing and keeps all of it readable from the sitting picker.

The December set is coded `SCH-D16-01` … `SCH-D16-30`; October's is `SCH-01` …
`SCH-30` and 90 older placeholders sit behind them, all inactive.

Note that the bank holds **exactly** `questions_per_paper` questions, so every
student sees all 30. What differs between two students is the order of the
questions and the order of the options within each, which is what
`option_order` records per attempt. Put more than 30 active rows in and the
paper becomes a genuine random subset.

## Leads and signups are not the same thing

A **lead** is a person. It is unique on phone number and lives forever: the
same student sitting three scholarship tests is one lead.

A **signup** is that person putting their hand up for **one sitting**, and it
is what the dashboard counts. Without it the only question the data could
answer was "how many people have ever registered", which after October was 885
and had nothing to do with the December test.

`scholarship_signups` is unique on `(lead_id, test_session)` and carries the
context of that particular registration — ip, device id, fingerprint, user
agent, utm and referrer — because a student who comes back in December may
arrive from a different ad, on a different phone.

`register()` writes one on every path, including the returning student who
already has a lead. That is the case that used to write nothing at all, which
is why December read zero while October's 885 sat in the same card.

### Where the backfilled rows came from

The table was created after two campaigns had already run, so its history is
reconstructed. The `source` column says how, rather than letting inferred rows
pass as observed ones:

| `source` | Meaning |
|---|---|
| `live` | A real registration, recorded by the API as it happened. |
| `backfill_attempt` | Derived from an attempt. Sitting the paper proves the signup; this is fact. |
| `backfill_date` | Derived from the registration date. Only for registrations that never produced an attempt. |

The date rule is safe here because the two campaigns are six weeks apart with
nothing in between: 15–31 October, then 11 December. Anything before 1 November
is October's. If a future campaign ran closer to the one before it that rule
would not hold — but by then every row is `live` and the question does not
arise.

### First-touch attribution

`utm_*` and the referrer are read on **page load** and remembered, not read at
the moment of registering. Someone taps an ad, reads the page, leaves, and
comes back the next day by typing the address; reading the query string at
registration time would record that as `direct` and give the ad no credit.

## One attempt per student, per test

Each attempt row carries a `test_session` — the config key of the test it
belongs to (`2026-10-18`, `2026-12-16`). The unique index is on
`(lead_id, test_session)`, so a student gets exactly one attempt at each test
and sitting an earlier one never locks them out of the next. The database
refuses the second attempt, not just the page, so the rule cannot be talked
round from the client.

**Relaunching the test is three config rows and nothing else.** Set
`test_session` to the new test's date alongside the new `window_*_utc` and
`results_visible_utc` values. Every reporting view reads `test_session` from
config, so the leaderboard, tie groups, integrity review and CRM export all
move to the new test on their own and the previous test's rows stay on file,
queryable by `test_session`.

One thing that does **not** move on its own: the `WINNERS` map in
`gc_scholarship_api.ts`, which pins the announced 100% winners to the session
named in `WINNERS_SESSION`. It is keyed by phone number, so leaving it pointed
at an old session is the whole point of that constant — a past winner who sits
the new test must be shown what they scored in *this* test. Give each test its
own entry when its winners are announced.

A dry run is also **invisible to the live page**. Both pages sit on one origin
and share one `localStorage` key, so after a rehearsal the live page boots
holding the tester's number — and `status`, `register` and `result` would have
reported that rehearsal as a real attempt, greeting the team with "You have
already taken this test" on the page they are about to send to students. All
three now hide an `is_demo` attempt from any caller without the demo key, and
`start` clears one outright so it can never consume a student's single real
attempt.

### Shutting the dry run down before go-live

```sql
update scholarship_config set value = 'false' where key = 'demo_enabled';
```

That one row kills the demo path entirely — the key stops working everywhere,
within the 30-second config cache and without a redeploy. Both steps are done
for 18 October: the row is set and `seminar-edom.html` is deleted.

Rotate `demo_key` to a fresh value every time you re-enable a dry run.
Cloudflare Pages keeps every past deployment alive at its own permanent URL, so
an old snapshot of a rehearsal page still exists and still presents whatever key
it was built with. A new key is what makes those snapshots inert — it is why the
`gcb-dryrun-…` key from the first rehearsal no longer opens anything.

Leads and attempts left over from the rehearsal are all flagged `is_demo`, so
they are already absent from `scholarship_lead_export`, `scholarship_results`
and `scholarship_tie_groups`. To remove them outright:

```sql
delete from scholarship_leads;   -- cascades to attempts and events
```

One thing to know if you keep them: a number that registered during the
rehearsal still carries `is_demo = true` on its **lead** row. If that person
sits the real test, their attempt counts normally and the one-attempt rule
applies to them as to anyone else, but the lead stays out of the CRM export.
The `delete` above is the clean fix.

## How the dashboard is gated

`/gc-admin` on the same domain; its seven tabs are described above.

It is gated on `scholarship_config.admin_key`, checked **server-side** in the
`admin` action with a constant-time compare. The page never contains the key:
it asks whoever opens it and holds the answer in `sessionStorage`, so closing
the tab forgets it. Rotate the key by updating that one config row; every open
session is locked out at its next refresh.

Everything the endpoint returns comes from the reporting views, so demo rows
are excluded there as everywhere else.

### Attempts that were never finished

An attempt closes itself from the browser — the student submits, the timer
fires, or the page is left and the exit handler submits it. **A browser killed
outright does none of those**, so the row stays `in_progress` with its answers
saved but never marked, and a never-marked attempt has no score and does not
appear in `scholarship_results`.

The dashboard flags these in red once the window is closed, because at that
point they are abandoned papers rather than people still writing. They need
finalising before results go out, or those students simply vanish from the
rankings.

## Load

Sized for roughly 1,250 concurrent students. What each one costs:

| Request | When | Per student |
|---|---|---|
| `status` | landing page, every 60s while waiting | ~15 |
| `start` | once, at 2:00 PM | 1 |
| `sync` | ~1.2s after each answer, clear or review toggle | ~40 |
| `sync` | 45s heartbeat — **only if something is unsaved** | ~0 |
| `submit` | once | 1 |

The heartbeat used to fire every 20 seconds whether or not anything had
changed, so a student reading one question for three minutes wrote the same
row nine times. Every change already saves itself ~1.2s later, so the
heartbeat is now purely a safety net for a save that failed, and sends nothing
when nothing is pending.

That matters because each `sync` rewrites a wide row — `question_ids`,
`option_order` and `answers`, around 3 KB — and Postgres MVCC rewrites the
whole row every time. At 1,250 students this takes the test window from
roughly 160,000 row rewrites to 56,000, and the sustained request rate from
about 90/s to about 31/s. The pre-test polling burst halves to ~21/s.

`api()` resolves whatever the HTTP status was, so a 500 arrives as a body with
`ok` false rather than as a rejection. `doSync` therefore checks `ok === true`
before considering the work saved; anything else leaves it pending and retries
with exponential backoff and jitter, so a server wobble does not put the whole
cohort into lockstep retries.

If you ever expect appreciably more than 1,250, the lever is compute: the
project runs on a Micro instance (256 MB shared buffers), and autovacuum is
what falls behind first. Upgrade it in the Supabase dashboard **well before**
the window opens, not during.

## Timeline

| When (IST) | What |
|---|---|
| Sun 18 Oct, 2:00 PM | Test opens. Countdown hits zero, Start Test appears. |
| Sun 18 Oct, 4:30 PM | Last entry. Anyone who has started keeps their full 30 minutes. |
| Sun 18 Oct, 5:00 PM | Hard close. Any paper still open auto-submits. |
| Wed 21 Oct, 2:00 PM | **Everything lands together:** marks unlock on the result page, the answer key with explanations becomes downloadable, and the **winners are announced in the WhatsApp community**. |

The time of day on Wednesday was not specified, so 2:00 PM IST is assumed.
Change `results_visible_utc` and `winners_announce_utc` if the WhatsApp
announcement goes out at a different hour — both are config rows, no redeploy.

Papers are marked the instant they are submitted — the score exists in
`scholarship_attempts` immediately. What is withheld is *showing* it. On
submission the student gets confetti and a congratulations message naming the
6 PM release, and nothing else. The Edge Function refuses to return a score or
a key before `results_visible_utc`, so the gate is not a UI trick.

That gap exists for a reason: if scores were shown at 2:30 PM, students still
inside the window would learn the key from friends who had finished.

### The WhatsApp community

Winners are announced in the community, so joining it is how a student finds
out. The invite is offered in three places: on the registration confirmation,
in a popup after submitting (2.4 seconds in, once the confetti has landed so
the ask arrives on a clean screen), and as a standing card on the result page
for anyone who dismissed the popup.

The link lives in `scholarship_config.whatsapp_community_url` and is served
through `status`, so it can be rotated with one SQL update if the invite is
ever revoked. The page carries the same URL as a hard-coded fallback for the
case where the status call has not landed yet:

```sql
update scholarship_config set value = '<new invite link>'
 where key = 'whatsapp_community_url';
```

### Tie-break: time taken

Scholarships are decided on marks first. Where students finish level on marks,
the one who completed the test in less time takes the higher rank — this is
stated in the test instructions, in the T&C the student ticks before starting,
on the result screen and in the downloaded answer key.

Duration only decides the **top 3**. From rank 4 down, students who share a
mark **share a rank**: rank is the score tier, not the position, so everyone
on the same score sits on the same rank (e.g. ninety-six students on 120, once
the three fastest have taken ranks 1–3, all share rank 4). `scholarship_ranks`
has always worked this way, and `scholarship_results_all` now matches it, so
the admin leaderboard and the student result page can never disagree.

A draw is only reached when two papers match on marks **and** on duration to
the second — a tie even the duration rule cannot separate. `scholarship_tie_groups`
lists those groups:

```sql
select * from scholarship_tie_groups;   -- only groups still needing a draw
select * from scholarship_results;      -- every student, ranked
```

**Per-sitting scope.** The shared-rank-after-top-3 rule applies to the
December 2026 sitting onward (`test_session > '2026-10-18'`). The 18 Oct 2026
sitting is frozen on the rule it was announced under — every tie broken by
duration, all the way down — because its ranks 4–10 were already awarded under
a T&C the students accepted. `scholarship_results_all` branches on the sitting
date to keep that history exactly as it was.

## Loading the real questions

The live paper is **already loaded**: 30 nursing MCQs, placeholders retired.
`gc_scholarship_questions.json` is the source of truth — edit it there and
re-import so the repo and the database never drift apart.

```sql
-- confirm what is live
select count(*) filter (where not is_placeholder) as real_questions,
       count(*) filter (where is_placeholder)     as placeholders
from scholarship_questions where active;           -- expect 30, 0
```

### Question 4 — corrected

As supplied, Q4 gave **B) Blood sugar level** as the answer while its own
explanation described **Diabetes Insipidus**, which is monitored by urine
output and specific gravity. The answer and its explanation disagreed, and
the explanation publishes to every student at 6 PM.

It is now **C) Urine output and specific gravity**, with the explanation
rewritten to match (`SCH-04`). Both the database and
`gc_scholarship_questions.json` carry the correction.

If you ever need to change an answer again, do it **before 2 PM on test day**.
Scores are computed at submission, so an edit afterwards would leave the
published key disagreeing with marks already awarded.

### No A/B/C/D labels

Options carry no letter — not on the paper, not in the downloaded answer key.
Each student sees the options in their own shuffled order, so a letter would
point at a different option for the next student; removing it means there is
no shorthand ("Q2 is B, Q3 is C") worth passing around mid-window. The key
names the correct answer in words instead.

This is cosmetic only. An answer is stored as the *position* the student
clicked and mapped back through `option_order` on the server, so scoring never
used the letters and is unaffected.

### One paper for everyone — a deliberate choice

With exactly 30 questions and 30 served, every student sits the same paper.
**Keep it that way.** This was decided on fairness grounds: drawing a random
subset from a larger pool means two students are scored against different
questions, and with a ₹50,000 scholarship on the line the student who happened
to draw the harder set has a real grievance. One paper for everyone removes
that argument entirely.

The cost is accepted knowingly. Question order and option order are still
shuffled per student, which stops a plain "answer is B, C, A…" list being
useful, but it does **not** stop someone photographing the questions at
2:30 PM and sending them to a friend who starts at 4:00 PM. That is what
`scholarship_integrity` and the manual top-10 review before awarding are for.

**Do not "fix" this by loading more questions.** Adding more rows to
`scholarship_questions` than `questions_per_paper` silently switches the draw
back on and every student gets a different paper — which is the thing this
decision rules out. If the pool ever does need to grow, raise
`questions_per_paper` to match it in the same change.

---

## Operations

Everything is config, not code. Change a row in `scholarship_config` and it
takes effect within 30 seconds — no redeploy.

The timestamps below are the **16 December 2026 sitting**. They are the live
values at the time of writing, not fixed settings — the authority is always the
`scholarship_config` table itself, so read it rather than this page if the two
disagree.

| Key | Value | Meaning |
|---|---|---|
| `test_session` | `2026-12-16` | Which test an attempt belongs to; scopes the one-attempt rule and every reporting view |
| `window_open_utc` | `2026-12-16T12:30:00Z` | 6:00 PM IST |
| `window_entry_utc` | `2026-12-16T17:30:00Z` | 11:00 PM IST — last moment anyone may *start* |
| `window_close_utc` | `2026-12-16T18:00:00Z` | 11:30 PM IST — hard close, everything auto-submits |
| `duration_minutes` | `30` | Per-student clock |
| `questions_per_paper` | `30` | Drawn from the active pool |
| `marks_correct` / `marks_wrong` | `4` / `-1` | Unanswered always scores 0 |
| `max_strikes` | `3` | Strikes before auto-submission |
| `tab_away_seconds` | `10` | Seconds off-tab that count as a strike |
| `max_leads_per_device` | `3` | Registrations per device |
| `max_leads_per_ip_hour` | `30` | Loose on purpose — college labs share one IP |
| `registration_open` | `true` | Set `false` to close the form |
| `results_visible_utc` | `2026-12-19T06:30:00Z` | Sat 19 Dec, 12:00 PM IST — marks and key unlock |
| `winners_announce_utc` | `2026-12-19T06:30:00Z` | Sat 19 Dec, 12:00 PM IST — winners on WhatsApp |
| `whatsapp_community_url` | the invite link | Served to the page; rotate here if revoked |

```sql
-- move the window (e.g. postpone by a week)
update scholarship_config set value='2026-10-25T08:30:00Z' where key='window_open_utc';

-- import questions from a staged CSV table
insert into scholarship_questions (code,subject,difficulty,question,options,correct_index,active)
select code, subject, difficulty, question,
       to_jsonb(array[option_a,option_b,option_c,option_d]),
       ascii(upper(correct_option)) - 65,
       true
from staging_questions;
```

### Test day

```sql
select * from scholarship_results order by rank;            -- ranked; ties share a rank
select * from scholarship_tie_groups;                       -- draws still needed, if any
select * from scholarship_lead_export;                      -- every lead, for the CRM
select * from scholarship_integrity order by strikes desc;  -- who to look at twice
```

`scholarship_results` decides the top 3 on score then `duration_seconds`
ascending; from rank 4 down, students on the same score share a rank (see
**Tie-break** above). Only papers level on score **and** duration are labelled
`LUCKY DRAW`. `scholarship_lead_export` includes people who registered and
never showed up — still leads worth calling.

### Before go-live

Twelve rows named `ZZTEST …` were inserted to prove the ranking and tie logic,
then marked `disqualified` so they are already excluded from every view. They
are harmless but untidy; deleting them needs a confirmed statement:

```sql
delete from scholarship_leads where name like 'ZZTEST %';   -- cascades to attempts
```

**Verify the top 10 against `scholarship_integrity` before promising anyone
money.** Look for high `strikes`, `leads_on_same_device > 1`, a suspiciously
low `minutes_taken`, or non-zero `devtools_attempts`.

---

## What the anti-cheat does and does not do

Enforced on the server, cannot be bypassed from a browser:

* **One attempt per lead** — a unique index on `scholarship_attempts.lead_id`.
  Not application logic; the database physically refuses a second row.
* **One lead per mobile number** — unique index, plus a `^[0-9]{10}$` check.
* **The clock** — start, expiry and the window are all server time. Changing
  the device clock does nothing.
* **The score** — computed server-side from question IDs the client can't alter.
* **Paper selection** — the same 30 questions for everyone, with question
  order and option order shuffled per student.

Client-side, a deterrent and an audit trail:

* 10 seconds off-tab = a strike; 3 strikes auto-submits.
* Copy, cut, paste, drag and right-click (mouse only — long-press still works
  on phones, where it's how you scroll) blocked.
* F12, Ctrl+Shift+I/J/C/K, Ctrl+U/S/P blocked; print CSS blanks the page.
* The paper is hidden the moment the window loses focus, so a screenshot taken
  mid-switch captures nothing.
* Opening the test in a second tab locks the older one.
* Fullscreen on desktop; leaving it is logged.
* Every switch, strike, clipboard attempt and devtools attempt is written to
  `scholarship_events` against the attempt.

**It cannot stop a second device.** Nothing that runs in a browser can. A
student with a phone beside their laptop is invisible to all of the above.
That is why scoring is server-side and why the top 10 should be verified —
and, if the scholarship is worth defending, why a short video call with the
winners before awarding is worth the half hour.

---

## Known gaps

* **Identity is unverified.** Name + number with no OTP was the chosen
  trade-off for conversion. A student can register a second number and sit the
  test again; the device and IP throttles raise the cost but do not remove it.
  Adding OTP later is a change to `register` in `scholarship-api` only.
* **No admin web page yet.** Reporting is the three SQL views above. A browser
  dashboard needs an `SCHOLARSHIP_ADMIN_KEY` secret set in the Supabase
  dashboard first.
* **Result lookup is by mobile number alone.** Anyone who knows a student's
  number could view that student's marks. That follows from having no OTP; it
  is consistent with the rest of the identity model, but worth knowing.
* **The paper is identical for everyone**, by choice — see "One paper for
  everyone" above. Question and option order are still shuffled per student,
  and there are no option letters to share, but the questions themselves can
  still be photographed and passed on. This is the accepted cost of scoring
  every student against the same questions.
