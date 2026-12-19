// ===========================================================================
// scholarship-api — Testbook Global scholarship test
//
// Every rule that decides who gets a free course lives in this file, on the
// server, because anything shipped to the browser is negotiable. In
// particular the answer key never crosses the wire: papers go out with the
// options only, and scoring happens here against question_ids the client
// cannot change.
//
// The client holds the anon key. The anon role has no RLS policy on any
// scholarship_* table, so it can read nothing directly; this function runs
// under the service role and is the only way in.
// ===========================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });

const fail = (code: string, message: string, status = 400, extra: Record<string, unknown> = {}) =>
  json({ ok: false, code, message, ...extra }, status);

// --- config ---------------------------------------------------------------
let cfgCache: Record<string, string> | null = null;
let cfgAt = 0;
async function config(): Promise<Record<string, string>> {
  if (cfgCache && Date.now() - cfgAt < 30_000) return cfgCache;
  const { data } = await db.from("scholarship_config").select("key,value");
  cfgCache = Object.fromEntries((data ?? []).map((r) => [r.key, r.value]));
  cfgAt = Date.now();
  return cfgCache;
}
const num = (c: Record<string, string>, k: string, d: number) => {
  const n = Number(c[k]);
  return Number.isFinite(n) ? n : d;
};

// --- validation -----------------------------------------------------------
// "Strictly 10 numerical digits" as specified, plus the leading 6-9 that every
// real Indian mobile number has. That extra digit-class check is what rejects
// 1234567890 and 0000000000, the two most common junk entries in a lead form.
const PHONE_RE = /^[6-9][0-9]{9}$/;
// \p{M} matters: Indic scripts build a syllable from a letter plus combining
// marks, so "प्रिया" is letter+mark+letter+mark+... Without \p{M} this regex
// rejects most names written in Devanagari, Tamil or Bengali.
const NAME_RE = /^[\p{L}][\p{L}\p{M}\s.'-]{1,59}$/u;

const clean = (v: unknown, max = 200) => String(v ?? "").trim().slice(0, max);

function clientIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for") ?? "";
  return (xff.split(",")[0] || req.headers.get("x-real-ip") || "").trim() || "unknown";
}

const token = () =>
  [...crypto.getRandomValues(new Uint8Array(24))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");

// Fisher-Yates. Math.random is fine here: shuffling a paper is not a secret,
// it only has to be unpredictable to a student comparing notes.
function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// --- window ---------------------------------------------------------------
type Phase = "before" | "open" | "entry_closed" | "closed";
// Which test an attempt belongs to. The one-attempt rule is scoped to this
// rather than to the lead, so sitting the October test does not lock a student
// out of this one — while a second attempt within this test is still refused.
function sessionKey(c: Record<string, string>): string {
  return c.test_session || String(c.window_open_utc ?? "").slice(0, 10);
}

async function windowState() {
  const c = await config();
  const now = new Date();
  const open = new Date(c.window_open_utc);
  const entry = new Date(c.window_entry_utc);
  const close = new Date(c.window_close_utc);
  let phase: Phase = "before";
  if (now >= close) phase = "closed";
  else if (now >= entry) phase = "entry_closed";
  else if (now >= open) phase = "open";
  return { now, open, entry, close, phase, cfg: c };
}

// When the answer key and marks become visible (6:00 PM IST on test day), and
// when the winners are announced. Scores exist from the moment a paper is
// submitted -- the test is marked hand to hand -- but nothing is shown until
// this moment, so no one can work out the key from other students' results
// while the window is still open.
async function resultGate() {
  const c = await config();
  const at = new Date(c.results_visible_utc);
  const winners = new Date(c.winners_announce_utc);
  return { ready: new Date() >= at, at, winners };
}

// A dry run for the team before the real thing. Demo callers must present the
// key held in config, which is checked here rather than trusted from the
// page, and `demo_enabled` turns the whole path off with one row before
// go-live. Everything a demo caller creates is flagged is_demo and filtered
// out of every reporting view, so a rehearsal cannot reach the leaderboard,
// the CRM export or the integrity review.
// A request that left before the deadline can still arrive after it on a bad
// phone connection. Thirty seconds covers that without being worth gaming.
const LATE_GRACE_MS = 30_000;

// How long before the sitting the dry run stops working, whatever the config
// says. The rehearsal is for the days beforehand, not for the morning of.
const DEMO_LOCKOUT_MS = 6 * 60 * 60_000;

async function isDemo(body: Record<string, unknown>): Promise<boolean> {
  const c = await config();
  if (c.demo_enabled === "false") return false;

  // A dry-run caller steps past the window check and gets its attempt deleted
  // so it can run again, which on the day of the sitting is unlimited retakes
  // and the paper handed out early. Turning the flag off before the sitting is
  // a thing a person has to remember, and the one time it is forgotten is the
  // time it matters, so the clock refuses the dry run regardless: from six
  // hours before the window opens until the sitting is closed, there is no
  // demo mode at all.
  const open = new Date(c.window_open_utc).getTime();
  const close = new Date(c.window_close_utc).getTime();
  const now = Date.now();
  if (now >= open - DEMO_LOCKOUT_MS && now < close) return false;

  const k = clean(body.demo_key, 64);
  return !!k && !!c.demo_key && k === c.demo_key;
}

// ===========================================================================
// admin — the internal leaderboard. Everything it returns is personal data
// (names, numbers, scores), so it is gated on a key held in config and never
// shipped in the page: the page asks the operator for it and forwards it.
// Reads come from the three reporting views, which already exclude demo rows
// and carry rank, tie groups and the prize band.
// ===========================================================================
// --- the CRM ---------------------------------------------------------------
// The CRM is a different Supabase project, so this is a cross-project read and
// it needs its own credentials. They are edge-function secrets and never reach
// the browser: the dashboard asks this function, and this function asks the
// CRM. Without the secrets the dashboard still works and the three CRM columns
// simply read as not linked, which is also what happens if the CRM is down --
// a scholarship dashboard must not go dark because another project did.
const CRM_URL = Deno.env.get("CRM_SUPABASE_URL") ?? "";
const CRM_KEY = Deno.env.get("CRM_SERVICE_ROLE_KEY") ?? "";
const crmConfigured = () => !!CRM_URL && !!CRM_KEY;

type CrmHit = { bd: string | null; lead_status: string | null };

// Both sides store ten digits, but a handful of CRM rows carry a 91 country
// code. Comparing the last ten digits matches those without widening anything:
// two different Indian mobiles never share their last ten.
const last10 = (p: string) => p.replace(/[^0-9]/g, "").slice(-10);

async function crmLookup(phones: string[]): Promise<Record<string, CrmHit>> {
  const out: Record<string, CrmHit> = {};
  if (!crmConfigured() || phones.length === 0) return out;
  const crm = createClient(CRM_URL, CRM_KEY, { auth: { persistSession: false } });

  // The phone list goes into the query string, so it is sent in chunks: nine
  // hundred numbers in one URL is past what the gateway accepts. The chunks are
  // independent reads, so they go out together rather than one after another --
  // with several hundred registrants that is the difference between the
  // dashboard loading in a second or two and the operator watching a spinner.
  // The BD-name lookup is independent too, so it rides alongside them.
  const CHUNK = 120;
  const slices: string[][] = [];
  for (let i = 0; i < phones.length; i += CHUNK) slices.push(phones.slice(i, i + CHUNK));

  const bdPromise = crm.from("v2_bd_members").select("id,name");
  const chunkResults = await Promise.all(slices.map((slice) => {
    const variants = slice.flatMap((p) => [p, "91" + p, "+91" + p]);
    return crm.from("v2_leads").select("phone,assigned_bd,lead_status").in("phone", variants);
  }));

  // assigned_bd is a uuid; the dashboard wants the person's name.
  const bdName: Record<string, string> = {};
  const { data: bds } = await bdPromise;
  for (const b of bds ?? []) bdName[String(b.id)] = String(b.name ?? "");

  for (const { data, error } of chunkResults) {
    if (error) throw new Error("crm: " + error.message);
    for (const r of data ?? []) {
      const bd = r.assigned_bd ? (bdName[String(r.assigned_bd)] || "unknown BD") : null;
      out[last10(String(r.phone))] = {
        bd,
        lead_status: (r.lead_status as string) ?? null,
      };
    }
  }
  return out;
}

// --- admissions and revenue -----------------------------------------------
// What the scholarship test actually earned. An admission counts towards a
// sitting when the student registered for THAT sitting and their admission was
// marked inside the sitting's window -- from the day before it through the
// tenth day after it. The paper is the thing being credited, so an admission
// closed before the test belongs to whatever brought the student in then, and
// one closed more than ten days after it has drifted too far from the sitting
// to be put down to it.
//
// The window is derived from the sitting rather than written down, so each
// sitting carries its own and October's figures do not quietly absorb
// December's. Midnight is IST midnight: the sales floor works in IST, and a
// UTC midnight would hand five and a half hours of one day's admissions to
// the day before.
function revenueCutoff(session: string): string {
  const day = Date.parse(session + "T00:00:00+05:30");
  if (!Number.isFinite(day)) return "1970-01-01T00:00:00.000Z";
  return new Date(day - 86_400_000).toISOString();
}

// The far end of the window. An admission counts only while it is still
// plausibly the test that brought the student in: from the day before the
// sitting (above) through the tenth day after it. The bound is exclusive and
// sits at IST midnight opening the eleventh day, so the whole of day ten is
// included and nothing past it is. A sitting far enough in the past therefore
// has a closed window and stops absorbing later admissions.
function revenueCutoffEnd(session: string): string {
  const day = Date.parse(session + "T00:00:00+05:30");
  if (!Number.isFinite(day)) return "2999-01-01T00:00:00.000Z";
  return new Date(day + 11 * 86_400_000).toISOString();
}

type CrmAdmission = {
  name: string; admitted_at: string;
  program_fee: number; collected_amount: number;
  payment_status: string; bd: string | null;
};

async function crmAdmissions(
  phones: string[], since: string, until: string,
): Promise<Record<string, CrmAdmission>> {
  const out: Record<string, CrmAdmission> = {};
  if (!crmConfigured() || phones.length === 0) return out;
  const crm = createClient(CRM_URL, CRM_KEY, { auth: { persistSession: false } });

  // Chunked like crmLookup, and for the same reason sent concurrently rather
  // than in series: the chunks are independent reads.
  const CHUNK = 120;
  const slices: string[][] = [];
  for (let i = 0; i < phones.length; i += CHUNK) slices.push(phones.slice(i, i + CHUNK));
  const chunkResults = await Promise.all(slices.map((slice) => {
    const variants = slice.flatMap((p) => [p, "91" + p, "+91" + p]);
    return crm.from("admissions")
      .select("candidate_name,candidate_phone,admitted_at,program_fee,collected_amount,payment_status,bd_name")
      .in("candidate_phone", variants)
      .gte("admitted_at", since)
      .lt("admitted_at", until);
  }));

  for (const { data, error } of chunkResults) {
    if (error) throw new Error("crm admissions: " + error.message);
    for (const r of data ?? []) {
      // A rejected payment is a payment the finance team looked at and threw
      // out, so it is not revenue and the admission behind it is not one
      // either. "pending" is the ordinary state of a fresh admission -- it
      // means nobody has verified the screenshot yet, not that anything is
      // wrong -- so it counts.
      if (String(r.payment_status ?? "") === "rejected") continue;
      const k = last10(String(r.candidate_phone));
      const prev = out[k];
      // One student can appear twice if an admission was redone. Keep the
      // latest, so the pair is counted once rather than twice.
      if (prev && prev.admitted_at >= String(r.admitted_at)) continue;
      out[k] = {
        name: String(r.candidate_name ?? "").trim(),
        admitted_at: String(r.admitted_at),
        program_fee: Number(r.program_fee) || 0,
        collected_amount: Number(r.collected_amount) || 0,
        payment_status: String(r.payment_status ?? ""),
        bd: (r.bd_name as string) ?? null,
      };
    }
  }
  return out;
}

async function isAdmin(body: Record<string, unknown>): Promise<boolean> {
  const c = await config();
  const k = clean(body.admin_key, 80);
  if (!k || !c.admin_key) return false;
  // Length-independent compare, so a wrong key cannot be narrowed down by
  // timing the response.
  const a = new TextEncoder().encode(k);
  const b = new TextEncoder().encode(c.admin_key);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function admin(body: Record<string, unknown>) {
  if (!(await isAdmin(body))) {
    return fail("unauthorized", "That admin key is not valid.", 401);
  }
  const w = await windowState();
  const g = await resultGate();
  const current = sessionKey(w.cfg);
  // The dashboard can look at a past sitting: test_session has already moved
  // to December, so without this October's 623 papers would be unreachable.
  const session = clean(body.session, 32) || current;

  const [att, allAtt, results, ties, leads,
         qstats, sstats, dstats, buckets, activity, integrity] = await Promise.all([
    db.from("scholarship_attempts")
      .select("id,certificate_no,status,submit_reason,score,is_demo,correct_count,wrong_count,unanswered_count,duration_seconds")
      .eq("test_session", session),
    db.from("scholarship_signups").select("test_session"),
    db.from("scholarship_results_all").select("*")
      .eq("test_session", session).order("rank", { ascending: true }),
    db.from("scholarship_tie_groups").select("*").order("rank", { ascending: true }),
    db.from("scholarship_signup_export").select("*")
      .eq("test_session", session).order("registered_at", { ascending: false }),
    db.from("scholarship_question_stats").select("*").eq("test_session", session),
    db.from("scholarship_subject_stats").select("*").eq("test_session", session),
    db.from("scholarship_difficulty_stats").select("*").eq("test_session", session),
    db.from("scholarship_score_buckets").select("*").eq("test_session", session)
      .order("bucket_floor", { ascending: true }),
    db.from("scholarship_activity_hourly").select("*").eq("test_session", session),
    db.from("scholarship_integrity_all").select("*").eq("test_session", session),
  ]);

  // Registrations FOR THIS SITTING, not every lead that ever existed: a student
  // who sat October only counts here once they come back and register for
  // December. These are the same rows the registrations tab lists, so the card
  // and the table cannot drift apart.
  const realLeads = leads.data ?? [];
  // Registrations that landed in the last 24h -- the only number that moves
  // while a campaign is still running and nobody has sat the paper yet.
  const dayAgo = Date.now() - 86_400_000;
  const last24 = realLeads.filter((r) =>
    r.registered_at && new Date(r.registered_at).getTime() >= dayAgo).length;
  const realAtt = (att.data ?? []).filter((r) => r.is_demo !== true);
  const done = realAtt.filter((a) => a.status !== "in_progress");
  const scores = done.map((a) => a.score ?? 0);
  const by = (reason: string) => done.filter((a) => a.submit_reason === reason).length;
  const sum = (f: (a: Record<string, any>) => number) =>
    done.reduce((t, a) => t + (f(a) || 0), 0);

  // Papers whose per-question record is on file. The rest were marked at a
  // supervised offline sitting: the score is official, the breakdown is not
  // on file, and nothing here invents one.
  const online = done.filter((a) => a.correct_count !== null);
  // The current sitting belongs in the list even when it has no signups and
  // no papers yet -- otherwise the picker hides on the one sitting that is open.
  const sessions = [...new Set([
    current,
    ...(allAtt.data ?? []).map((r) => r.test_session),
  ])].filter(Boolean).sort().reverse();

  // Where this sitting's registrations came from. Worth a card even before a
  // single paper is sat -- during a campaign it is the only thing moving.
  const srcCount: Record<string, number> = {};
  for (const r of (leads.data ?? [])) {
    const k = (r.utm_source as string) || "direct";
    srcCount[k] = (srcCount[k] ?? 0) + 1;
  }
  const srcRows = Object.entries(srcCount)
    .map(([source, count]) => ({ source, count }))
    .sort((a, b) => b.count - a.count);
  const topSource = srcRows.length ? srcRows[0].source : null;

  // Which of these people the CRM already knows, and which are genuinely new.
  // One lookup covers every view, so the leaderboard, the registrations list
  // and the integrity list cannot disagree with each other. It is wrapped
  // because an admin dashboard going blank over an optional column is a worse
  // failure than the column being empty.
  const phoneSet = new Set<string>();
  for (const rows of [leads.data ?? [], results.data ?? [], integrity.data ?? []]) {
    for (const r of rows) if (r.phone) phoneSet.add(last10(String(r.phone)));
  }
  // Both CRM reads -- the lead/BD lookup here and the admissions lookup below --
  // hit the same other project and do not depend on each other, so they are
  // started together and awaited where their results are first needed. On top
  // of the per-lookup chunk parallelism this is what keeps the dashboard load
  // to a couple of seconds rather than a dozen as the registrant list grows.
  const cutoff = revenueCutoff(session);
  const cutoffEnd = revenueCutoffEnd(session);
  const leadPhones = (leads.data ?? []).map((r) => last10(String(r.phone ?? ""))).filter(Boolean);
  const crmConfiguredNow = crmConfigured();
  const crmLookupP = crmConfiguredNow ? crmLookup([...phoneSet]) : null;
  const admissionsP = crmConfiguredNow ? crmAdmissions(leadPhones, cutoff, cutoffEnd) : null;

  let crm: Record<string, CrmHit> = {};
  let crmLinked = crmConfiguredNow;
  let crmError: string | null = crmLinked ? null : "CRM credentials are not set on this function.";
  if (crmLookupP) {
    try {
      crm = await crmLookupP;
    } catch (e) {
      crmLinked = false;
      crmError = String((e as Error).message || e).slice(0, 200);
    }
  }
  // The certificate number for each paper, keyed by attempt. It is stored on
  // the attempt and assigned once, so a certificate downloaded today and the
  // same one downloaded in March carry the same id. The reporting view does
  // not expose it, but it does expose attempt_id, which is enough to attach
  // it here without changing the view.
  const certByAttempt: Record<string, number> = {};
  for (const a of att.data ?? []) {
    if (a.id && a.certificate_no != null) certByAttempt[String(a.id)] = a.certificate_no as number;
  }

  // Admissions, and what they were worth, among the people who registered for
  // THIS sitting. The lookup is keyed on the registration list rather than on
  // everyone the dashboard mentions, because "registered for the exam" is the
  // condition being credited. It was started alongside the lead lookup above
  // and is awaited here; its own try/catch means a failure blanks only the two
  // revenue cards and leaves the CRM columns working, rather than taking both
  // down together.
  let admissions: Record<string, CrmAdmission> = {};
  let revenueLinked = crmConfiguredNow;
  let revenueError: string | null = crmConfiguredNow ? null : crmError;
  if (admissionsP) {
    try {
      admissions = await admissionsP;
    } catch (e) {
      revenueLinked = false;
      revenueError = String((e as Error).message || e).slice(0, 200);
    }
  }
  // Each admission carries the student's own paper alongside it: the name they
  // registered under, their rank and marks, their certificate number. The
  // sales team works this list, and "what did they score" is the first thing
  // asked about a student who is about to be called.
  //
  // A registrant who never sat the paper can still have an admission, and
  // their marks fields stay null rather than zero. Zero is a score somebody
  // earned by getting everything wrong; null is the absence of a paper, and
  // the two must not look alike on a list used to talk to students.
  const paperByPhone: Record<string, Record<string, unknown>> = {};
  for (const r of results.data ?? []) {
    if (r.phone) paperByPhone[last10(String(r.phone))] = r;
  }
  const regByPhone: Record<string, Record<string, unknown>> = {};
  for (const r of leads.data ?? []) {
    if (r.phone) regByPhone[last10(String(r.phone))] = r;
  }
  const admissionRows = Object.entries(admissions).map(([phone, a]) => {
    const paper = paperByPhone[phone];
    const reg = regByPhone[phone];
    return {
      phone,
      // The name on the admission and the name typed into the test form are
      // not always the same person's spelling of it. Both are kept: the
      // registered one leads, because that is the name on the certificate.
      name: (reg?.name as string) || a.name,
      crm_name: a.name,
      admitted_at: a.admitted_at,
      program_fee: a.program_fee, collected_amount: a.collected_amount,
      payment_status: a.payment_status, bd: a.bd,
      registered_at: (reg?.registered_at as string) ?? null,
      rank: paper ? paper.rank : null,
      score: paper ? paper.score : null,
      correct: paper ? paper.correct : null,
      wrong: paper ? paper.wrong : null,
      unanswered: paper ? paper.unanswered : null,
      minutes_taken: paper ? paper.minutes_taken : null,
      scholarship: paper ? paper.scholarship : null,
      submitted_at: paper ? paper.submitted_at : null,
      certificate_no: paper && paper.attempt_id
        ? (certByAttempt[String(paper.attempt_id)] ?? null) : null,
      sat_the_paper: !!paper,
    };
  }).sort((x, y) => (x.admitted_at < y.admitted_at ? 1 : -1));
  // Booked is what the student signed up for; collected is what has actually
  // landed. They are reported separately and never added together: the
  // collected figure runs from a ten per cent token to the whole fee
  // depending on how the student is paying, so one number cannot stand for
  // both without overstating something.
  const revenueBooked = admissionRows.reduce((t, a) => t + a.program_fee, 0);
  const revenueCollected = admissionRows.reduce((t, a) => t + a.collected_amount, 0);

  // An empty string rather than "new" when the CRM could not be reached: the
  // dashboard must never call somebody a new lead on the strength of a lookup
  // that did not happen.
  const withCrm = (rows: Record<string, unknown>[]) => rows.map((r) => {
    const hit = r.phone ? crm[last10(String(r.phone))] : undefined;
    return {
      ...r,
      crm_match: crmLinked ? (hit ? "existing" : "new") : "",
      crm_bd: hit?.bd ?? "",
      crm_lead_status: hit?.lead_status ?? "",
    };
  });
  const regRows = withCrm(leads.data ?? []);
  const crmExisting = crmLinked
    ? regRows.filter((r) => r.crm_match === "existing").length : null;

  const sorted = [...scores].sort((a, b) => a - b);
  const pct = (p: number) =>
    sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : null;

  return json({
    ok: true,
    server_now: w.now.toISOString(),
    phase: w.phase,
    results_visible_at: g.at.toISOString(),
    results_published: g.ready,
    session,
    current_session: current,
    sessions,
    summary: {
      registered: realLeads.length,
      started: realAtt.length,
      in_progress: realAtt.length - done.length,
      submitted: done.length,
      not_started: Math.max(0, realLeads.length - realAtt.length),
      registered_last_24h: last24,
      sources: Object.keys(srcCount).length,
      top_source: topSource,
      crm_existing: crmExisting,
      crm_new: crmExisting === null ? null : realLeads.length - crmExisting,
      admissions: revenueLinked ? admissionRows.length : null,
      revenue_booked: revenueLinked ? revenueBooked : null,
      revenue_collected: revenueLinked ? revenueCollected : null,
      submitted_manually: by("manual"),
      auto_timer: by("timer"),
      auto_navigation: by("navigation"),
      auto_strikes: by("strikes"),
      offline_proctored: by("offline_proctored"),
      highest: scores.length ? Math.max(...scores) : null,
      lowest: scores.length ? Math.min(...scores) : null,
      average: scores.length
        ? Math.round((scores.reduce((x, y) => x + y, 0) / scores.length) * 10) / 10
        : null,
      median: pct(0.5),
      p90: pct(0.9),
      // Cohort-wide marks breakdown, over the papers that have one.
      papers_with_breakdown: online.length,
      total_correct: sum((a) => a.correct_count),
      total_wrong: sum((a) => a.wrong_count),
      total_unanswered: sum((a) => a.unanswered_count),
      avg_minutes: online.length
        ? Math.round(sum((a) => a.duration_seconds) / online.length / 6) / 10
        : null,
    },
    crm_linked: crmLinked,
    crm_error: crmError,
    revenue_linked: revenueLinked,
    revenue_error: revenueError,
    revenue_cutoff: cutoff,
    revenue_cutoff_end: cutoffEnd,
    admissions: admissionRows,
    leaderboard: withCrm(results.data ?? []).map((r) => ({
      ...r, certificate_no: certByAttempt[String(r.attempt_id)] ?? null,
    })),
    tie_groups: ties.data ?? [],
    registrations: regRows, source_stats: srcRows,
    question_stats: qstats.data ?? [],
    subject_stats: sstats.data ?? [],
    difficulty_stats: dstats.data ?? [],
    score_buckets: buckets.data ?? [],
    activity: activity.data ?? [],
    integrity: withCrm(integrity.data ?? []),
  });
}

// ===========================================================================
// admin_answersheet -- one student's paper, question by question. Reads the
// scholarship_answersheet view, which resolves each stored answer back through
// that attempt's own option shuffle; the view's marks sum to the attempt's
// stored score for every paper marked online. A paper marked at an offline
// sitting has no per-question record, and this says so rather than
// reconstructing a breakdown that would contradict the official score.
// ===========================================================================
async function adminAnswersheet(body: Record<string, unknown>) {
  if (!(await isAdmin(body))) {
    return fail("unauthorized", "That admin key is not valid.", 401);
  }
  const phone = clean(body.phone, 10);
  if (!/^[6-9]\d{9}$/.test(phone)) {
    return fail("bad_phone", "Enter the student's 10-digit number.", 400);
  }
  const w = await windowState();
  const session = clean(body.session, 32) || sessionKey(w.cfg);

  const { data: lead } = await db.from("scholarship_leads")
    .select("id,name,phone,registered_at").eq("phone", phone).maybeSingle();
  if (!lead) return fail("not_found", "No registration on that number.", 404);

  const { data: att } = await db.from("scholarship_attempts")
    .select("*").eq("lead_id", lead.id).eq("test_session", session).maybeSingle();
  if (!att) {
    return json({
      ok: true, lead, session, attempt: null,
      note: "This student did not sit the test in this session.",
    });
  }

  const { data: rank } = await db.from("scholarship_results_all")
    .select("rank,scholarship").eq("test_session", session).eq("phone", phone).maybeSingle();

  const attempt = {
    status: att.status, submit_reason: att.submit_reason, score: att.score,
    correct: att.correct_count, wrong: att.wrong_count, unanswered: att.unanswered_count,
    total: (att.question_ids ?? []).length,
    started_at: att.started_at, submitted_at: att.submitted_at,
    duration_seconds: att.duration_seconds, strikes: att.strikes,
    disqualified: att.disqualified,
    rank: rank?.rank ?? null, scholarship: rank?.scholarship ?? null,
  };

  if (att.correct_count === null) {
    return json({
      ok: true, lead, session, attempt, sheet: [], marked_online: false,
      note: "This paper was marked at a supervised offline sitting. The score "
          + "on file is the official one; there is no per-question record for it.",
    });
  }

  const { data: sheet } = await db.from("scholarship_answersheet")
    .select("*").eq("attempt_id", att.id).order("q_no", { ascending: true });

  return json({ ok: true, lead, session, attempt, marked_online: true, sheet: sheet ?? [] });
}

// ===========================================================================
// register — create the lead. This is the lead-gen moment, so it stays as
// forgiving as it can be while still throttling the obvious abuse.
// ===========================================================================
// A lead is the person, unique on phone forever. A signup is that person
// putting their hand up for ONE sitting, and it is what the dashboard counts:
// an October registration is not a December one. Writing it is best-effort --
// a student who has reached this point is registered, and a failure to record
// the per-sitting row must never turn them away.
async function recordSignup(
  req: Request, leadId: string, session: string,
  body: Record<string, unknown>, demo: boolean,
) {
  try {
    await db.from("scholarship_signups").upsert({
      lead_id: leadId,
      test_session: session,
      register_ip: clientIp(req),
      device_id: clean(body.device_id, 64) || null,
      fp_hash: clean(body.fp_hash, 64) || null,
      user_agent: clean(req.headers.get("user-agent"), 300),
      utm: (body.utm && typeof body.utm === "object") ? body.utm : {},
      referrer: clean(body.referrer, 300) || null,
      is_demo: demo,
      source: "live",
    }, { onConflict: "lead_id,test_session", ignoreDuplicates: true });
  } catch (_) { /* never block a registration on analytics */ }
}

async function register(req: Request, body: Record<string, unknown>) {
  const name = clean(body.name, 60);
  const phone = clean(body.phone, 10);
  const deviceId = clean(body.device_id, 64);
  const fpHash = clean(body.fp_hash, 64);
  const ip = clientIp(req);

  if (!NAME_RE.test(name)) return fail("bad_name", "Please enter your full name.");
  if (!PHONE_RE.test(phone)) {
    return fail("bad_phone", "Enter a valid 10-digit mobile number (starting 6, 7, 8 or 9).");
  }
  const demo = await isDemo(body);

  // Already registered? Re-registering is not an error — a student may come
  // back on test day from the same link. Hand back the same lead.
  const c = await config();
  const { data: existing } = await db
    .from("scholarship_leads").select("id,name,is_demo").eq("phone", phone).maybeSingle();

  if (existing) {
    // Scoped to this test: an October attempt on this number is not a reason
    // to turn the student away from December's.
    const { data: att } = await db
      .from("scholarship_attempts").select("status,is_demo")
      .eq("lead_id", existing.id).eq("test_session", sessionKey(c)).maybeSingle();
    // A returning student is only signed up for THIS sitting once they come
    // back and register for it, which is what this call is.
    if (!att && c.registration_open === "false") {
      return fail("registration_closed", "Registration for this test has closed.", 403);
    }
    await recordSignup(req, existing.id, sessionKey(c), body, demo || existing.is_demo === true);
    const countsAgainstThem = !!att && (att.is_demo !== true || demo);
    return json({
      ok: true, lead_id: existing.id, name: existing.name, returning: true,
      attempted: countsAgainstThem && att!.status !== "in_progress",
    });
  }

  if (c.registration_open === "false") {
    return fail("registration_closed", "Registration for this test has closed.", 403);
  }

  // Device throttle. A fresh localStorage id is cheap to clear, so it is
  // paired with a passive fingerprint: clearing one still trips the other.
  const maxDev = num(c, "max_leads_per_device", 3);
  // A rehearsing team shares a handful of laptops, so the throttles that
  // protect the real funnel would block them within minutes.
  if (deviceId && !demo) {
    const { count } = await db.from("scholarship_leads")
      .select("id", { count: "exact", head: true }).eq("device_id", deviceId);
    if ((count ?? 0) >= maxDev) {
      return fail("device_limit",
        "This device has already been used to register the maximum number of students.", 429);
    }
  }
  if (fpHash && !demo) {
    const { count } = await db.from("scholarship_leads")
      .select("id", { count: "exact", head: true }).eq("fp_hash", fpHash);
    if ((count ?? 0) >= maxDev * 3) {
      return fail("device_limit",
        "This device has already been used to register the maximum number of students.", 429);
    }
  }
  // IP throttle is deliberately loose: a school lab or a college hostel puts
  // dozens of genuine students behind one address.
  const since = new Date(Date.now() - 3600_000).toISOString();
  const { count: ipCount } = await db.from("scholarship_leads")
    .select("id", { count: "exact", head: true })
    .eq("register_ip", ip).gte("registered_at", since);
  if (!demo && (ipCount ?? 0) >= num(c, "max_leads_per_ip_hour", 30)) {
    return fail("ip_limit", "Too many registrations from this network. Please try again later.", 429);
  }

  const { data: lead, error } = await db.from("scholarship_leads").insert({
    name, phone, device_id: deviceId || null, fp_hash: fpHash || null,
    register_ip: ip, user_agent: clean(req.headers.get("user-agent"), 300),
    utm: (body.utm && typeof body.utm === "object") ? body.utm : {},
    is_demo: demo,
  }).select("id,name").single();

  // Two tabs submitting at once both pass the existence check above.
  if (error?.code === "23505") {
    const { data: raced } = await db
      .from("scholarship_leads").select("id,name").eq("phone", phone).single();
    await recordSignup(req, raced!.id, sessionKey(c), body, demo);
    return json({ ok: true, lead_id: raced!.id, name: raced!.name, returning: true });
  }
  if (error) return fail("db_error", "Could not complete registration. Please try again.", 500);

  await recordSignup(req, lead.id, sessionKey(c), body, demo);
  return json({ ok: true, lead_id: lead.id, name: lead.name, returning: false });
}

// ===========================================================================
// status — what the landing page polls. Server time is authoritative so the
// countdown cannot be skipped by changing the device clock.
// ===========================================================================
async function status(body: Record<string, unknown>) {
  const w = await windowState();
  const out: Record<string, unknown> = {
    ok: true,
    server_now: w.now.toISOString(),
    window_open: w.open.toISOString(),
    window_entry_close: w.entry.toISOString(),
    window_close: w.close.toISOString(),
    phase: w.phase,
    duration_minutes: num(w.cfg, "duration_minutes", 30),
    questions_per_paper: num(w.cfg, "questions_per_paper", 30),
    max_strikes: num(w.cfg, "max_strikes", 3),
    tab_away_seconds: num(w.cfg, "tab_away_seconds", 10),
    results_visible_at: w.cfg.results_visible_utc,
    winners_announce_at: w.cfg.winners_announce_utc,
    results_ready: new Date() >= new Date(w.cfg.results_visible_utc),
    // Served from config so the community link can be rotated without a
    // redeploy; the page carries the same URL as a fallback.
    whatsapp_url: w.cfg.whatsapp_community_url ?? null,
  };

  // Staged winners reveal for the current sitting. The top three are announced
  // one rank at a time (Rank 1 at 12 PM, Rank 2 at 3 PM, Rank 3 at 6 PM IST);
  // full marks and the answer key stay locked until results_visible_at (7 PM
  // IST). Names only here -- no phone, no score -- and gated on server time so
  // a device clock cannot pull a name forward.
  const nowMs = w.now.getTime();
  const podiumAt = [
    w.cfg.podium_rank1_utc, w.cfg.podium_rank2_utc, w.cfg.podium_rank3_utc,
  ].map((v) => Date.parse(v ?? ""));
  let revealed = 0;
  for (let i = 0; i < 3; i++) {
    if (Number.isFinite(podiumAt[i]) && nowMs >= podiumAt[i]) revealed = i + 1;
  }
  const winners: Array<{ rank: number; name: string }> = [];
  if (revealed > 0) {
    const { data: top } = await db.from("scholarship_results_all")
      .select("rank,name").eq("test_session", sessionKey(w.cfg))
      .lte("rank", revealed).order("rank", { ascending: true });
    const seen = new Set<number>();
    for (const r of top ?? []) {
      const rk = Number(r.rank);
      if (rk < 1 || rk > revealed || seen.has(rk)) continue;
      seen.add(rk);
      winners.push({ rank: rk, name: String(r.name ?? "").trim() });
    }
  }
  out.podium = {
    revealed,
    winners,
    reveal_at: {
      "1": w.cfg.podium_rank1_utc ?? null,
      "2": w.cfg.podium_rank2_utc ?? null,
      "3": w.cfg.podium_rank3_utc ?? null,
    },
    full_results_at: w.cfg.results_visible_utc ?? null,
    full_ready: out.results_ready,
  };

  const phone = clean(body.phone, 10);
  if (PHONE_RE.test(phone)) {
    const { data: lead } = await db
      .from("scholarship_leads").select("id,name").eq("phone", phone).maybeSingle();
    if (lead) {
      out.lead_id = lead.id;
      out.name = lead.name;
      const { data: att } = await db.from("scholarship_attempts")
        .select("status,score,is_demo").eq("lead_id", lead.id)
        .eq("test_session", sessionKey(w.cfg)).maybeSingle();
      // A rehearsal attempt is not an attempt. The team dry-runs the demo
      // page with their own numbers, and the live page shares an origin with
      // it, so without this filter the first thing they see on the real page
      // is "You have already taken this test" -- a lock the live `start`
      // would never actually have applied.
      const demoCaller = await isDemo(body);
      out.attempt_status = (att && (att.is_demo !== true || demoCaller))
        ? att.status : null;
    }
  }
  return json(out);
}

// ===========================================================================
// start — issues the paper. Enforces the window and the one-attempt rule,
// and returns questions with the answer key stripped.
// ===========================================================================
async function start(req: Request, body: Record<string, unknown>) {
  const w = await windowState();
  const c = w.cfg;

  const leadId = clean(body.lead_id, 40);
  const phone = clean(body.phone, 10);
  let lead: { id: string; name: string } | null = null;
  if (leadId) {
    const { data } = await db.from("scholarship_leads")
      .select("id,name").eq("id", leadId).maybeSingle();
    lead = data;
  } else if (PHONE_RE.test(phone)) {
    const { data } = await db.from("scholarship_leads")
      .select("id,name").eq("phone", phone).maybeSingle();
    lead = data;
  }
  if (!lead) return fail("not_registered", "Please register before starting the test.", 404);

  const demo = await isDemo(body);

  // An attempt already on file for THIS test decides everything that follows.
  // A student's October attempt is a different test and is ignored here; the
  // unique index on (lead_id, test_session) still refuses a second attempt at
  // this one, so the one-attempt rule holds within the test.
  const session = sessionKey(c);
  let { data: prior } = await db.from("scholarship_attempts")
    .select("*").eq("lead_id", lead.id).eq("test_session", session).maybeSingle();

  // A rehearsal is meant to be repeatable, so whatever the demo lead left
  // behind is cleared and run again. The same clearance applies to a live
  // caller: a dry run must never consume a student's one real attempt, and
  // the one-attempt unique index would otherwise refuse the real row.
  if (prior && prior.is_demo === true) {
    await db.from("scholarship_events").delete().eq("attempt_id", prior.id);
    await db.from("scholarship_attempts").delete().eq("id", prior.id);
    prior = null;
  }

  if (prior && prior.status === "in_progress") {
    const over = w.now >= new Date(prior.expires_at);

    // Who is asking? This endpoint identifies a student by phone number, and a
    // phone number is not a secret -- they are swapped in WhatsApp groups all
    // day. The branch below SUBMITS the paper on the caller's say-so, so
    // without this check one unauthenticated request ends any student's live
    // test. The device id is random, kept in localStorage, and survives the
    // refresh this branch exists to handle, so the student who actually
    // refreshed still passes while a stranger does not.
    const tok = clean(body.token, 64);
    const dev = clean(body.device_id, 64);
    const owns = (!!tok && tok === prior.token)
      || (!!prior.device_id && !!dev && dev === prior.device_id);

    // Once the clock has run out there is nothing left to protect: anyone may
    // trigger the close-out, and the marks are the ones autosaved in time.
    if (!owns && !over) {
      await db.from("scholarship_events").insert({
        attempt_id: prior.id, lead_id: lead.id, kind: "foreign_start", counted: false,
        detail: { ip: clientIp(req), device_id: dev || null },
      });
      return fail("in_progress_elsewhere",
        "A test is already running on this number on another device. It will be "
        + "submitted automatically when the time runs out. If that was not you, "
        + "contact support straight away.", 409);
    }

    // The student opened the paper, left it, and has come back. Leaving ends
    // the attempt: resuming would make a refresh the way to shake off
    // accumulated strikes, which is exactly the hole the strike rule exists
    // to close. The answers autosaved up to that point are what gets marked,
    // so they lose the remaining time rather than the work.
    await finalise(prior, prior.answers ?? {},
      over ? "timer" : "navigation",
      over ? "expired" : "auto_submitted");
    return fail("submitted_on_exit",
      over
        ? "Your 30 minutes are over and the test has been submitted."
        : "Your test was submitted when you left the test page. Only one attempt is allowed.",
      403);
  }

  if (prior) {
    return fail("already_attempted",
      "Our records show you have already taken this test. Only one attempt is allowed.", 403);
  }

  // The window is the real gate; only a verified demo caller steps past it.
  if (!demo) {
    if (w.phase === "before") return fail("not_open", "The test has not started yet.", 403);
    if (w.phase === "entry_closed") {
      return fail("entry_closed", "Entry to the test has closed. The last start time was 11:30 PM.", 403);
    }
    if (w.phase === "closed") return fail("closed", "This test is now closed.", 403);
  }

  // Draw the paper. Each student gets a different subset in a different
  // order with the options shuffled, so a screenshot shared mid-window is
  // worth very little to whoever receives it.
  //
  // A demo run draws from the RETIRED questions instead of the live ones. The
  // dry-run page exists to be screenshotted -- the walkthrough sent out as
  // instructions is made from it -- and a screenshot of a live question is a
  // leaked question however carefully it is cropped. The retired pool is a
  // real paper that has already been sat, so the demo still looks and behaves
  // exactly like the test while showing nothing a student will be marked on.
  // Everything downstream keys off the question ids stored on the attempt, so
  // marking and the answer sheet work on a retired paper unchanged.
  //
  // The retired rows are not all real questions: most of them are the original
  // "[PLACEHOLDER n -- replace before go-live] What is 10 + 12?" seed rows,
  // which would make a walkthrough sent to students look unfinished. They
  // announce themselves in their own text, so they are excluded by it rather
  // than by an id range that would silently rot the next time the pool is
  // topped up. If that ever leaves nothing behind, the no_questions error
  // below says so in the dry run instead of quietly serving arithmetic.
  const wanted = num(c, "questions_per_paper", 30);
  const poolQuery = db.from("scholarship_questions")
    .select("id,options").eq("active", !demo);
  const { data: pool } = await (demo
    ? poolQuery.not("question", "ilike", "%PLACEHOLDER%")
    : poolQuery);
  if (!pool || pool.length === 0) {
    return fail("no_questions", "The question paper is not ready. Please contact support.", 503);
  }
  const picked = shuffle(pool).slice(0, Math.min(wanted, pool.length));
  const qids = picked.map((q) => q.id);
  const order: Record<string, number[]> = {};
  for (const q of picked) {
    order[String(q.id)] = shuffle([...Array((q.options as unknown[]).length).keys()]);
  }

  const durationMs = num(c, "duration_minutes", 30) * 60_000;
  // Whichever comes first: the student's own 30 minutes, or the hard close.
  // A demo run is not inside the window at all, so it just gets the full 30.
  const expires = demo
    ? new Date(w.now.getTime() + durationMs)
    : new Date(Math.min(w.now.getTime() + durationMs, w.close.getTime()));

  const { data: created, error } = await db.from("scholarship_attempts").insert({
    lead_id: lead.id, token: token(), question_ids: qids, option_order: order,
    expires_at: expires.toISOString(), start_ip: clientIp(req),
    device_id: clean(body.device_id, 64) || null, is_demo: demo,
    test_session: session,
  }).select("*").single();

  if (error?.code === "23505") {
    return fail("already_attempted",
      "Our records show you have already taken this test. Only one attempt is allowed.", 403);
  }
  if (error) return fail("db_error", "Could not start the test. Please try again.", 500);

  // Was this device ever used to register this student? It is not proof of
  // identity -- anyone can register a number they know -- but a paper drawn on
  // a device that never registered the student is the single most useful
  // signal available when deciding, afterwards, whether they sat it themselves.
  const startDev = clean(body.device_id, 64);
  const { count: knownDevice } = await db.from("scholarship_signups")
    .select("id", { count: "exact", head: true })
    .eq("lead_id", lead.id).eq("device_id", startDev);
  await db.from("scholarship_events").insert({
    attempt_id: created.id, lead_id: lead.id, kind: "paper_issued", counted: false,
    detail: {
      ip: clientIp(req), device_id: startDev || null,
      device_registered_this_lead: (knownDevice ?? 0) > 0,
      identified_by: clean(body.lead_id, 40) ? "lead_id" : "phone",
    },
  });

  return json({
    ok: true, resumed: false, token: created.token, name: lead.name,
    questions: await buildPaper(qids, order), answers: {}, marked_review: [], strikes: 0,
    server_now: w.now.toISOString(), expires_at: created.expires_at,
    max_strikes: num(c, "max_strikes", 3),
    tab_away_seconds: num(c, "tab_away_seconds", 10),
  });
}

// Build the student-facing paper. The select list is explicit and omits
// correct_index — the key is never loaded into this function's memory at all
// on this path, let alone serialised to the client.
async function buildPaper(qids: number[], order: Record<string, number[]>) {
  const { data } = await db.from("scholarship_questions")
    .select("id,question,options,subject").in("id", qids);
  const byId = new Map((data ?? []).map((q) => [q.id, q]));
  return qids.map((id, i) => {
    const q = byId.get(id)!;
    const opts = q.options as string[];
    const ord = order[String(id)] ?? [...Array(opts.length).keys()];
    return { n: i + 1, id, question: q.question, subject: q.subject, options: ord.map((o) => opts[o]) };
  });
}

// ===========================================================================
// sync — autosave plus the integrity log. Called on every answer change and
// on every proctoring event, so a browser that dies mid-test still has the
// student's work on the server.
// ===========================================================================
async function sync(body: Record<string, unknown>) {
  const t = clean(body.token, 64);
  const { data: att } = await db.from("scholarship_attempts")
    .select("*").eq("token", t).maybeSingle();
  if (!att) return fail("bad_token", "Session not found.", 404);
  if (att.status !== "in_progress") {
    return fail("already_submitted", "This test has already been submitted.", 409);
  }

  const now = new Date();
  // The countdown runs in the student's own browser, so it is not a limit --
  // a token read off the network tab is enough to keep writing answers for as
  // long as you like. The deadline has to be checked here as well. The grace
  // is for a request that left on time and arrived late on a slow phone
  // connection; it is not extra thinking time.
  if (now.getTime() > new Date(att.expires_at).getTime() + LATE_GRACE_MS) {
    await finalise(att, att.answers ?? {}, "timer", "auto_submitted");
    return fail("time_over", "Your time is over, and the test has been submitted "
      + "with the answers saved before the deadline.", 409);
  }

  const patch: Record<string, unknown> = { last_seen_at: now.toISOString() };
  if (body.answers && typeof body.answers === "object") patch.answers = body.answers;
  if (Array.isArray(body.marked_review)) patch.marked_review = body.marked_review;
  if (typeof body.strikes === "number") patch.strikes = Math.max(att.strikes, body.strikes | 0);

  await db.from("scholarship_attempts").update(patch).eq("id", att.id);

  if (body.event && typeof body.event === "object") {
    const ev = body.event as Record<string, unknown>;
    await db.from("scholarship_events").insert({
      attempt_id: att.id, lead_id: att.lead_id,
      kind: clean(ev.kind, 40) || "unknown",
      detail: ev.detail ?? {}, counted: ev.counted !== false,
    });
  }

  const remaining = Math.max(0, Math.floor((new Date(att.expires_at).getTime() - now.getTime()) / 1000));
  return json({ ok: true, server_now: now.toISOString(), remaining_seconds: remaining });
}

// ===========================================================================
// submit — the only place a score is ever produced.
// ===========================================================================
async function submit(body: Record<string, unknown>) {
  const t = clean(body.token, 64);
  const { data: att } = await db.from("scholarship_attempts")
    .select("*").eq("token", t).maybeSingle();
  if (!att) return fail("bad_token", "Session not found.", 404);

  const g = await resultGate();
  const gateInfo = {
    results_ready: g.ready,
    results_visible_at: g.at.toISOString(),
    winners_announce_at: g.winners.toISOString(),
    server_now: new Date().toISOString(),
  };

  if (att.status !== "in_progress") {
    return json({
      ok: true, already: true, submitted: true, ...gateInfo,
      total: att.question_ids.length,
      ...(g.ready
        ? { score: att.score, correct: att.correct_count,
            wrong: att.wrong_count, unanswered: att.unanswered_count }
        : {}),
    });
  }

  // Same reasoning as sync: after the deadline the answers in the request are
  // not trusted, and the paper is marked on what was autosaved while the clock
  // was still running.
  const late = Date.now() > new Date(att.expires_at).getTime() + LATE_GRACE_MS;
  const answers = late
    ? (att.answers ?? {})
    : ((body.answers && typeof body.answers === "object")
        ? body.answers as Record<string, number> : (att.answers ?? {}));
  const reason = late ? "timer" : (clean(body.reason, 20) || "manual");
  const r = await finalise(att, answers, reason,
    reason === "manual" ? "submitted" : "auto_submitted");

  // The paper is marked immediately, but the marks stay behind the gate.
  return json({
    ok: true, submitted: true, ...gateInfo,
    total: r.total, status: r.status,
    ...(g.ready
      ? { score: r.score, correct: r.correct, wrong: r.wrong, unanswered: r.unanswered }
      : {}),
  });
}

// Public bucket URL for the three 100% winner banners (uploaded separately).
const BANNER_BASE = "https://uxdrldreaockdloqvojs.supabase.co/storage/v1/object/public/winners/";

// The three announced 100% scholarship winners OF THE OCTOBER TEST, in the
// order their banners were produced. Each winner's result page shows their own
// banner and rank. The display fields here drive only the result page; the
// stored exam records are never touched and keep each student's actual marked
// paper.
//
// WINNERS_SESSION is what keeps this honest. The map is keyed by phone, so
// without it a December attempt by one of these three numbers would be shown
// October's rank and October's 110 marks as its own December result — marks
// that student did not earn in that test. Every later test needs its own
// announced winners here, keyed to its own session.
const WINNERS_SESSION = "2026-10-18";
const WINNERS: Record<string, {
  rank: number; banner: string;
  score?: number; correct?: number; wrong?: number; unanswered?: number;
}> = {
  "9779575357": { rank: 1, banner: "winner-sandhya.jpg", score: 110, correct: 28, wrong: 2, unanswered: 0 },
  "6391440231": { rank: 2, banner: "winner-naina.jpg" },
  "8018910428": { rank: 3, banner: "winner-snehi.jpg" },
};

// ===========================================================================
// result -- marks plus the full answer key, released only after the gate.
// ===========================================================================
async function result(body: Record<string, unknown>) {
  const g = await resultGate();
  const now = new Date();

  let att: Record<string, any> | null = null;
  let leadName = "";

  const t = clean(body.token, 64);
  if (t) {
    const { data } = await db.from("scholarship_attempts").select("*").eq("token", t).maybeSingle();
    att = data;
    if (att) {
      const { data: l } = await db.from("scholarship_leads")
        .select("name").eq("id", att.lead_id).maybeSingle();
      leadName = l?.name ?? "";
    }
  } else {
    const phone = clean(body.phone, 10);
    if (!PHONE_RE.test(phone)) {
      return fail("bad_phone", "Enter the 10-digit mobile number you registered with.");
    }
    const { data: lead } = await db.from("scholarship_leads")
      .select("id,name").eq("phone", phone).maybeSingle();
    if (!lead) return fail("not_registered", "We have no record of this number.", 404);
    leadName = lead.name;
    // Scoped to the test this page is running. A number can now carry one
    // attempt per test, so looking up by lead alone would be ambiguous — and
    // answering with an October attempt here would show marks from a different
    // paper beside this test's rank and prize.
    const { data } = await db.from("scholarship_attempts")
      .select("*").eq("lead_id", lead.id)
      .eq("test_session", sessionKey(await config())).maybeSingle();
    att = data;
  }

  // Same rule as `status`: a rehearsal attempt is not the student's result.
  // Without this, a team member who dry-ran the demo would be shown their
  // practice score as their real one when results go out.
  if (att && att.is_demo === true && !(await isDemo(body))) att = null;
  if (!att) return fail("no_attempt", "We could not find a test attempt for this number.", 404);
  if (att.status === "in_progress") {
    return fail("in_progress", "Your test is still in progress.", 409);
  }

  // A demo attempt can see its own key immediately; real attempts wait for
  // the published release time like everyone else.
  const ready = g.ready || (att.is_demo === true && await isDemo(body));

  const base: Record<string, unknown> = {
    ok: true, name: leadName, is_demo: att.is_demo === true,
    results_ready: ready,
    results_visible_at: g.at.toISOString(),
    winners_announce_at: g.winners.toISOString(),
    server_now: now.toISOString(),
    total: (att.question_ids as number[]).length,
  };
  if (!ready) return json(base);

  // Past the gate, so the key can go out. Each entry is rebuilt in the option
  // order this particular student saw, otherwise "you answered B" would point
  // at a different option than the one on their screen.
  const { data: qs } = await db.from("scholarship_questions")
    .select("id,question,options,subject,correct_index,explanation").in("id", att.question_ids);
  const byId = new Map((qs ?? []).map((q) => [q.id, q]));

  const key = (att.question_ids as number[]).map((id, i) => {
    const q = byId.get(id);
    if (!q) return null;
    const opts = q.options as string[];
    const ord: number[] = att!.option_order?.[String(id)] ?? [...Array(opts.length).keys()];
    const shown = ord.map((o) => opts[o]);
    const correctPos = ord.indexOf(q.correct_index);
    // The key carries the paper and the right answers, nothing more. A
    // student's own choices are deliberately not returned: they get their
    // score, not a question-by-question replay of what they picked.
    return {
      n: i + 1, subject: q.subject, question: q.question, options: shown,
      correct_choice: correctPos,
      explanation: q.explanation,
    };
  }).filter(Boolean);

  // The student's own rank (hybrid shared-rank) and prize band. Only ever the
  // caller's own rank is returned -- no one can read another student's.
  const { data: lph } = await db.from("scholarship_leads")
    .select("phone").eq("id", att.lead_id).maybeSingle();
  const ph = lph?.phone ?? "";
  const { data: rk } = await db.from("scholarship_ranks")
    .select("rank,band").eq("lead_id", att.lead_id).maybeSingle();

  let rank: number | null = rk?.rank ?? null;
  let band: string | null = rk?.band ?? null;
  let banner: string | null = null;
  let dScore = att.score, dCorrect = att.correct_count,
      dWrong = att.wrong_count, dUnans = att.unanswered_count;

  // The three announced 100% winners are shown in banner order — only on the
  // test they actually won, never carried over onto a later attempt.
  const w = att.test_session === WINNERS_SESSION ? WINNERS[ph] : undefined;
  if (w) {
    rank = w.rank; band = "top3"; banner = BANNER_BASE + w.banner;
    if (w.score !== undefined) {
      dScore = w.score; dCorrect = w.correct!; dWrong = w.wrong!; dUnans = w.unanswered!;
    }
  }

  // Prize band -> what the result popup offers. `win50` is a wire identifier
  // shared by three places that must agree: the `band` the `scholarship_ranks`
  // view returns, the `kind` sent from here, and the branch that renders it on
  // the page. Change one without the others and ranks 4-10 silently get no
  // prize at all, so renaming it means a view migration, this file and a page
  // deploy together. (`offer60` still carries the old amount in its name: it
  // is the counselling team's hand-picked offer rather than a rank band, and
  // renaming it is the same three-way change.)
  let prize: Record<string, unknown> | null = null;
  if (band === "top3") {
    prize = { kind: "full", banner };
  } else if (band === "win50") {
    prize = { kind: "win50" };
  } else if (band === "participant") {
    const { data: toff } = await db.from("scholarship_team_offers")
      .select("phone").eq("phone", ph).maybeSingle();
    if (toff) {
      prize = { kind: "offer60" };
    } else {
      const { data: claimed } = await db.from("scholarship_gift_claims")
        .select("phone").eq("phone", ph).maybeSingle();
      prize = { kind: "gift30", claimed: !!claimed };
    }
  }

  return json({
    ...base,
    score: dScore, correct: dCorrect, wrong: dWrong,
    unanswered: dUnans, duration_seconds: att.duration_seconds,
    status: att.status, submitted_at: att.submitted_at,
    rank, band, prize,
    answer_key: key,
  });
}

// Scores the paper against the key and closes the attempt out. Answers arrive
// as a display position; option_order maps that back to the real option, so a
// student reading the network tab learns nothing about which one is right.
async function finalise(
  att: Record<string, any>,
  answers: Record<string, number>,
  reason: string,
  status: string,
) {
  const c = await config();
  const marksRight = num(c, "marks_correct", 4);
  const marksWrong = num(c, "marks_wrong", -1);
  const { data: keys } = await db.from("scholarship_questions")
    .select("id,correct_index").in("id", att.question_ids);
  const keyById = new Map((keys ?? []).map((k) => [k.id, k.correct_index]));

  let correct = 0, wrong = 0, unanswered = 0;
  for (const qid of att.question_ids as number[]) {
    const raw = answers[String(qid)];
    if (raw === undefined || raw === null || raw < 0) { unanswered++; continue; }
    const ord: number[] = att.option_order?.[String(qid)] ?? [0, 1, 2, 3];
    const chosenOriginal = ord[raw as number];
    if (chosenOriginal === keyById.get(qid)) correct++; else wrong++;
  }
  const score = correct * marksRight + wrong * marksWrong;
  const now = new Date();
  const duration = Math.max(0,
    Math.round((now.getTime() - new Date(att.started_at).getTime()) / 1000));

  await db.from("scholarship_attempts").update({
    answers, status, submit_reason: reason, submitted_at: now.toISOString(),
    score, correct_count: correct, wrong_count: wrong,
    unanswered_count: unanswered, duration_seconds: duration,
  }).eq("id", att.id);

  return {
    score, correct, wrong, unanswered,
    total: (att.question_ids as number[]).length,
    duration_seconds: duration, status,
  };
}

// ===========================================================================
// gift_claim -- a participant outside the top 10 asking us to action their
// R30,000 participation offer. We record the claim so the team can follow up;
// nothing about marks, ranks or the answer key is touched.
// ===========================================================================
async function giftClaim(body: Record<string, unknown>) {
  let leadId: string | null = null, phone: string | null = null;
  const t = clean(body.token, 64);
  if (t) {
    const { data: att } = await db.from("scholarship_attempts")
      .select("lead_id").eq("token", t).maybeSingle();
    if (att) {
      leadId = att.lead_id;
      const { data: l } = await db.from("scholarship_leads")
        .select("phone").eq("id", leadId).maybeSingle();
      phone = l?.phone ?? null;
    }
  } else {
    const p = clean(body.phone, 10);
    if (PHONE_RE.test(p)) {
      const { data: l } = await db.from("scholarship_leads")
        .select("id,phone").eq("phone", p).maybeSingle();
      if (l) { leadId = l.id; phone = l.phone; }
    }
  }
  if (!phone) return fail("not_registered", "We could not find your registration.", 404);
  await db.from("scholarship_gift_claims")
    .upsert({ phone, lead_id: leadId }, { onConflict: "phone" });
  return json({ ok: true, claimed: true });
}

// ===========================================================================
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return fail("method", "POST only", 405);

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return fail("bad_json", "Invalid request body."); }

  const action = clean(body.action, 20);
  try {
    switch (action) {
      case "register": return await register(req, body);
      case "status":   return await status(body);
      case "start":    return await start(req, body);
      case "sync":     return await sync(body);
      case "submit":   return await submit(body);
      case "result":   return await result(body);
      case "gift_claim": return await giftClaim(body);
      case "admin":    return await admin(body);
      case "admin_answersheet": return await adminAnswersheet(body);
      default:         return fail("bad_action", "Unknown action.");
    }
  } catch (e) {
    console.error("scholarship-api", action, e);
    return fail("server_error", "Something went wrong. Please try again.", 500);
  }
});
