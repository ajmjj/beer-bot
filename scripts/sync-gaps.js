// Backfill beers the bot missed by paging WhatsApp history on demand.
// Crawls backward from the newest message the server delivers down to the last known
// beer's timestamp, inserting anything missing. Idempotent — safe to run repeatedly.
// Runs on its OWN linked device (.baileys_auth.sync), so it can run in parallel with
// the live bot. First run prints a QR — scan it in WhatsApp → Linked Devices once.
// A beer counts only as a NUMBER captioned on a photo/video — plain-text numbers (replies,
// typos, chatter) are ignored. Collects every such message first, then per number keeps the
// EARLIEST poster that fits the running count as ground truth: inserts missing beers, and (with --fix) corrects a wrong
// recorded sender / fills a missing push_name. Same history window as inserts.
// After a long outage pass --since with a date just before it began: the default only chases
// gaps from the last 5 days. Numbers that don't fit the group's running count are held as typos.
// Every crawl is saved; --cached reuses it without contacting WhatsApp, so you can write exactly
// what a --dry-run showed. The full list goes to sync-report.txt, only a summary to the console.
// Usage: node scripts/sync-gaps.js [--since=YYYY-MM-DD] [--dry-run] [--cached] [--fix]
//        [--export=_chat.txt]     also use a chat export (repeatable, e.g. one from another member)
//        [--reassign=FROM-TO:FROM-TO]  numbers the group counted twice : numbers it then skipped
import "dotenv/config";
import makeWASocket, { useMultiFileAuthState, fetchLatestBaileysVersion, proto, DisconnectReason } from "@whiskeysockets/baileys";
import qrcode from "qrcode-terminal";
import pino from "pino";
import { parseBeer, maskPhone } from "../src/parser.js";
import { insertBeers, correctBeerMember } from "../src/store.js";
import { readFileSync, writeFileSync } from "node:fs";
import { isIsolatedJump } from "../src/guard.js";
import { resolveChain, correctBlocks, reassignRepeats } from "../src/chain.js";
import { parseExportPosts, exportOnlyPosts } from "../src/export-merge.js";
import { acquireSessionLock } from "../src/session-lock.js";
import { createClient } from "@supabase/supabase-js";

const GROUP_JID = process.env.GROUP_JID;
if (!GROUP_JID) { console.error("GROUP_JID not set"); process.exit(1); }
const FIX = process.argv.includes("--fix"); // also overwrite wrong senders, not just insert missing
const DRY = process.argv.includes("--dry-run"); // report only, write nothing
const CACHED = process.argv.includes("--cached"); // reuse the last crawl, no WhatsApp connection
const sinceArg = process.argv.find((a) => a.startsWith("--since"));
const SINCE = sinceArg ? new Date(sinceArg.split("=")[1] ?? "").getTime() : null;
if (Number.isNaN(SINCE) || SINCE > Date.now()) { console.error("--since needs a past date, e.g. --since=2026-11-30"); process.exit(1); }
const EXPORTS = process.argv.filter((a) => a.startsWith("--export=")).map((a) => a.slice(9)) // repeatable
  .map((file) => ({ file, posts: parseExportPosts(readFileSync(file, "utf8")) }));
const reassignArg = process.argv.find((a) => a.startsWith("--reassign"));
const REASSIGN = reassignArg?.match(/^--reassign=(\d+)-(\d+):(\d+)-(\d+)$/)?.slice(1).map(Number);
if (reassignArg && !(REASSIGN && REASSIGN[0] <= REASSIGN[1] && REASSIGN[2] <= REASSIGN[3])) { console.error("--reassign needs e.g. --reassign=338-438:447-546"); process.exit(1); }
const MAX_SKIP = 5; // same tolerance as the live bot's guard

const REVOKE = proto.Message.ProtocolMessage.Type.REVOKE;
const MESSAGE_EDIT = proto.Message.ProtocolMessage.Type.MESSAGE_EDIT;
const num = (jid) => (jid ? jid.split("@")[0].split(":")[0] : null);
const logger = pino({ level: "warn" });

// A beer must be a NUMBER captioned on a photo/video. Returns the caption for image/video
// messages (unwrapping ephemeral / view-once / doc-with-caption), or null for anything else —
// so plain-text numbers (replies, typos, chatter) are never counted as beers.
function mediaCaption(message) {
  const m =
    message?.ephemeralMessage?.message ??
    message?.viewOnceMessage?.message ??
    message?.viewOnceMessageV2?.message ??
    message?.documentWithCaptionMessage?.message ??
    message;
  const media = m?.imageMessage ?? m?.videoMessage;
  return media ? (media.caption ?? "") : null;
}

// fetchMessageHistory only pages backward, so we seed from the newest delivered message
// and crawl back to `cutoff`. Cutoff reaches the oldest gap within LOOKBACK days so recent
// interior holes get filled — bounded so we don't chase months-old human-skips forever.
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false } });

// Paginate: a single select caps at 1000 rows.
const existing = [];
for (let from = 0; ; from += 1000) {
  const { data: page, error } = await supabase.from("beers").select("beer_number, ts, participant, member, push_name").order("beer_number", { ascending: true }).range(from, from + 999);
  if (error) { console.error(error.message); process.exit(1); }
  existing.push(...page);
  if (page.length < 1000) break;
}
const known = new Set(existing.map((r) => r.beer_number));
const byNum = new Map(existing.map((r) => [r.beer_number, r])); // for sender reconciliation
const maxTs = existing.reduce((m, r) => Math.max(m, new Date(r.ts).getTime()), 0);

const LOOKBACK = 5 * 24 * 60 * 60_000; // only chase gaps from the last 5 days
const SYNC_AUTH_DIR = ".baileys_auth.sync";   // own linked device → runs alongside the bot
const SYNC_LOCK = ".baileys_auth.sync.lock";  // locks only against another sync run, not the bot
const CACHE_FILE = ".sync-crawl.json"; // git-ignored; grows across runs, since WhatsApp sends history only once
const REPORT_FILE = "sync-report.txt";
const PAGE_SIZE = 50;                          // WhatsApp caps fetchMessageHistory ~50
const MAX_PAGES = SINCE ? 5000 : 500;                         // ponytail: backstop only (~25k msgs/run); cutoff + end-of-history are the real stops, export+backfill handles gaps older than LOOKBACK
const RUN_TIMEOUT_MS = (SINCE ? 60 : 10) * 60_000; // hard backstop; a long outage takes many pages
const ANCHOR_WAIT_MS = SINCE ? 5 * 60_000 : 60_000; // how long to wait for the first group message
const HOLE_MS = 3 * 60 * 60_000;     // a silence this long might be history we were not sent → ask for it
const FRESH_MS = 30 * 60_000;        // need a message this recent to know the newest end is covered
const SETTLE_MS = 90_000;            // history arrives in chunks; wait for a pause before looking for holes
const HISTORY_WAIT_MS = 10 * 60_000; // a new link can take minutes before the first chunk arrives
const recentFloor = Date.now() - LOOKBACK;
let cutoff = maxTs - 5 * 60_000; // default: just the live tip
for (let i = 1; i < existing.length; i++) {
  if (existing[i].beer_number !== existing[i - 1].beer_number + 1) {
    const lowerTs = new Date(existing[i - 1].ts).getTime();
    if (lowerTs >= recentFloor && lowerTs < cutoff) cutoff = lowerTs; // reach back to the oldest recent gap
  }
}
cutoff -= 5 * 60_000;
if (SINCE) cutoff = SINCE;
console.log(`Loaded ${known.size} beers. Crawling back to ${new Date(cutoff).toLocaleString()}${DRY ? " (dry-run)" : ""}.`);

let inserted = 0, held = 0;
let mismatches = 0, fixes = 0;
const crawlByNum = new Map(); // beer_number -> [{ ts, participant, pushName, member, wa_message_id, raw_caption }] — reconciled after the crawl
let frontierBeer = Infinity; // lowest beer number scanned so far (crawl goes backward → numbers decrease)
let oldestKey = null, oldestTs = Infinity;
let newestTs = 0;
let sawGroupMsg = false;
let pageSignal = null; // resolves the in-flight page wait when a history batch arrives
let lastBatchAt = 0;
const timeline = new Map(); // message id -> { key, ts } for real group messages, to find holes and anchor pages
const checkedHoles = new Set(); // upper message ids whose preceding silence is confirmed genuine
const openHoles = new Map();    // upper message id -> description, when WhatsApp never answered
let done = false;
let bigGaps = 0;
const revoked = new Set(); // ids of messages deleted for everyone
const warnings = []; // why this crawl may be incomplete

// Collect only — the crawl sees the same number from newest to oldest and can see duplicate
// posters; we decide the authoritative (earliest) sender once, in reconcile(), after the crawl.
function ingest(msg) {
  if (msg.key?.remoteJid !== GROUP_JID) return;
  sawGroupMsg = true;
  const msgTs = Number(msg.messageTimestamp) * 1000;
  if (msgTs < oldestTs) { oldestTs = msgTs; oldestKey = msg.key; }
  if (msgTs > newestTs) { newestTs = msgTs; }
  if (msg.message && !msg.message.protocolMessage && !msg.message.reactionMessage) timeline.set(msg.key.id, { key: msg.key, ts: msgTs });

  // Edits carry the new content in a protocol message; re-parse it.
  const proto_msg = msg.message?.protocolMessage;
  if (proto_msg && proto_msg.type === REVOKE && proto_msg.key?.id) { revoked.add(proto_msg.key.id); return; }
  const text = mediaCaption(proto_msg?.type === MESSAGE_EDIT ? proto_msg.editedMessage : msg.message);
  if (text === null) return;           // not a photo/video → not a beer
  const beerNum = parseBeer(text);
  if (beerNum === null) return;
  if (beerNum < frontierBeer) frontierBeer = beerNum;

  const participant = num(msg.key.participant);
  const list = crawlByNum.get(beerNum) ?? [];
  list.push({ ts: new Date(msgTs), participant, pushName: msg.pushName ?? null, member: msg.pushName || participant || "unknown", wa_message_id: msg.key.id, raw_caption: text });
  crawlByNum.set(beerNum, list);
}

// Group posts whose numbers run on from each other, for a short console summary.
function printRuns(label, posts, shown) {
  const runs = [];
  for (const p of [...posts].sort((a, b) => a.ts - b.ts)) {
    const last = runs.at(-1)?.at(-1);
    if (last && Math.abs(p.n - last.n) <= MAX_SKIP) runs.at(-1).push(p); else runs.push([p]);
  }
  for (const run of runs) {
    const ns = run.map((p) => p.n), lo = Math.min(...ns), hi = Math.max(...ns);
    console.log(`[${label}] ${run.length} post${run.length === 1 ? "" : "s"} #${lo}${hi > lo ? `–#${hi}` : ""}${shown ? ` (posted as #${Math.min(...run.map(shown))}…)` : ""}, ${run[0].ts.toLocaleString()} → ${run.at(-1).ts.toLocaleString()}`);
  }
}

// After the crawl: per number, the earliest poster that fits the running count is ground truth.
// Insert missing beers; with --fix, correct a wrong recorded sender and fill a missing push_name.
async function reconcile() {
  const inWindow = (p) => !SINCE || p.ts.getTime() >= SINCE; // --since also limits what gets inserted
  const maxKnown = existing.at(-1)?.beer_number ?? 0;
  const posts = [...crawlByNum].flatMap(([n, list]) => list.map((e) => ({ ...e, n })));
  // Each export is matched on its own: the same person can have a different name on each phone.
  for (const { file, posts: exported } of EXPORTS) {
    const stored = existing.map((b) => ({ n: b.beer_number, ts: new Date(b.ts), participant: b.participant }));
    const extra = exportOnlyPosts(exported, posts.filter((p) => !p.unresolved), stored);
    const added = new Map(extra.map((p) => [`${p.n}|${Math.round(p.ts / 1000)}`, p]));
    for (let i = posts.length - 1; i >= 0; i--) { // an earlier export's unknown sender may be known here
      if (!posts[i].unresolved) continue;
      const k = `${posts[i].n}|${Math.round(posts[i].ts / 1000)}`;
      if (added.get(k)?.participant) posts.splice(i, 1); else added.delete(k);
    }
    posts.push(...added.values());
    console.log(`[export] ${file}: ${exported.length} numbered photos, ${[...added.values()].filter(inWindow).length} new since the start date`);
  }
  const report = [];
  const chain = resolveChain(posts);
  const { chosen } = chain;
  let { reused } = chain;
  const { corrected, off } = correctBlocks(chain, (n) => known.has(n));
  printRuns("corrected", corrected.filter((p) => !SINCE || p.ts.getTime() >= SINCE), (p) => p.postedAs);
  if (REASSIGN) {
    const m = reassignRepeats(chain, REASSIGN.slice(0, 2), REASSIGN.slice(2), (n) => known.has(n));
    reused = m.reused;
    console.log(`[reassign] ${m.repeats} repeated beers, ${m.slots} free skipped numbers → ${m.moved.length} moved`);
    for (const p of m.moved) report.push(`reassign #${p.postedAs} → #${p.n} by ${p.member} @ ${p.ts.toLocaleString()}`);
    if (m.moved.length) console.log(`[reassign] from #${m.moved[0].postedAs} (${m.moved[0].ts.toLocaleString()}) to #${m.moved.at(-1).postedAs} (${m.moved.at(-1).ts.toLocaleString()})`);
    if (m.repeats > m.slots) console.log(`[reassign] NOTE: ${m.repeats - m.slots} did not fit — check the list before writing.`);
  }
  const allNums = new Set([...known, ...chosen.keys()]);
  const heldPosts = off.filter((p) => inWindow(p) && !(byNum.get(p.n)?.participant === p.participant && known.has(p.n)));
  const unmatched = []; // export-only posts whose sender's id is unknown or ambiguous
  let firstNew = null, lastNew = null;

  for (const beerNum of [...chosen.keys()].sort((a, b) => a - b)) {
    const first = chosen.get(beerNum);
    if (!known.has(beerNum)) {
      if (!inWindow(first)) continue;
      if (isIsolatedJump(beerNum, maxKnown, allNums, MAX_SKIP)) { heldPosts.push(first); continue; }
      if (first.unresolved) { unmatched.push(first); continue; }
      const line = `#${beerNum} by ${first.member} @ ${first.ts.toLocaleString()}${first.postedAs ? ` (posted as #${first.postedAs})` : ""}`;
      if (DRY) {
        inserted++;
        report.push(`would insert ${line}`);
      } else {
        try {
          const n = await insertBeers([{ beer_number: beerNum, member: first.member, push_name: first.pushName, participant: first.participant, ts: first.ts, raw_caption: first.raw_caption, source: first.source ?? "sync", wa_message_id: first.wa_message_id }]);
          if (!n) continue;
          inserted++;
          report.push(`inserted ${line}`);
        } catch (e) { console.error(`[sync] failed #${beerNum}:`, e.message); continue; }
      }
      firstNew ??= first; lastNew = first;
      continue;
    }

    const db = byNum.get(beerNum);
    const senderWrong = first.participant && db.participant !== first.participant;
    const pushMissing = first.pushName && !db.push_name; // store the display name we now have
    if (!senderWrong && !pushMissing) continue;
    const what = senderWrong ? `${db.member}(${maskPhone(db.participant)}) → ${first.member}(${maskPhone(first.participant)})` : `fill push_name → ${first.pushName}`;
    report.push(`fix #${beerNum} ${what}${FIX && !DRY ? "" : "  (dry-run)"}`);
    mismatches++;
    if (FIX && !DRY) { await correctBeerMember(beerNum, { participant: first.participant ?? db.participant, pushName: first.pushName, member: first.member }); fixes++; }
  }

  held = heldPosts.length;
  const reusedPosts = reused.filter((p) => inWindow(p) && p.participant !== chosen.get(p.n).participant);
  for (const p of heldPosts) report.push(`held #${p.n} by ${p.member} @ ${p.ts.toLocaleString()} — does not fit the running count`);
  for (const p of reusedPosts) report.push(`reused #${p.n} by ${p.member} @ ${p.ts.toLocaleString()} — number already taken by ${chosen.get(p.n).member}`);
  for (const p of unmatched) report.push(`unmatched #${p.n} by ${p.member} @ ${p.ts.toLocaleString()} — in the export, but the sender could not be identified`);
  writeFileSync(REPORT_FILE, report.join("\n") + "\n");
  if (firstNew) console.log(`[new] #${firstNew.n} (${firstNew.ts.toLocaleString()}) → #${lastNew.n} (${lastNew.ts.toLocaleString()})`);
  const newest = posts.reduce((m, p) => Math.max(m, p.ts.getTime()), 0);
  if (newest) console.log(`[newest] latest numbered photo received: ${new Date(newest).toLocaleString()}`);
  if (unmatched.length) console.log(`[unmatched] ${unmatched.length} beers from ${new Set(unmatched.map((p) => p.member)).size} senders in the export could not be tied to a member; not inserted, listed in the report`);
  // The real completeness test: which numbers since the start does nobody have?
  const seen = [...existing.map((b) => ({ n: b.beer_number, ts: new Date(b.ts) })), ...[...chosen.values()].filter(inWindow)].sort((a, b) => a.n - b.n);
  let missing = 0;
  for (let i = 1; i < seen.length; i++) {
    const size = seen[i].n - seen[i - 1].n - 1;
    if (size < 1 || seen[i].ts.getTime() < (SINCE ?? cutoff)) continue;
    missing += size;
    if (size >= 10) console.log(`[missing] ${size} numbers #${seen[i - 1].n + 1}–#${seen[i].n - 1}, ${seen[i - 1].ts.toLocaleString()} → ${seen[i].ts.toLocaleString()}`);
    if (size > 20) bigGaps++;
  }
  console.log(`[missing] ${missing} numbers in total have no photo`);
  printRuns("held", heldPosts);
  printRuns("reused", reusedPosts);
}

function ingestBatch(messages, isHistory) {
  for (const msg of messages) ingest(msg);
  if (!isHistory) return;
  lastBatchAt = Date.now();
  if (pageSignal) { const r = pageSignal; pageSignal = null; r(); }
}

function addSaved(saved) {
  const have = new Set([...crawlByNum.values()].flat().map((e) => e.wa_message_id));
  for (const p of saved.posts) {
    if (have.has(p.wa_message_id) || revoked.has(p.wa_message_id)) continue;
    const list = crawlByNum.get(p.n) ?? [];
    list.push({ ...p, ts: new Date(p.ts) });
    crawlByNum.set(p.n, list);
    if (p.n < frontierBeer) frontierBeer = p.n;
  }
}

if (CACHED) {
  let saved;
  try { saved = JSON.parse(readFileSync(CACHE_FILE, "utf8")); }
  catch { console.error(`No saved crawl in ${CACHE_FILE} — run once without --cached first.`); process.exit(1); }
  addSaved(saved);
  oldestTs = saved.oldestTs;
  warnings.push(...(saved.warnings ?? []));
  sawGroupMsg = true;
  await finish(`Using crawl saved ${new Date(saved.savedAt).toLocaleString()}.`);
}

acquireSessionLock(SYNC_LOCK); // exit only if another sync run holds the sync session (the bot uses a different lock)
const { state, saveCreds } = await useMultiFileAuthState(SYNC_AUTH_DIR);
const { version } = await fetchLatestBaileysVersion();

let sock;          // reassigned on each (re)connect; pageBack reads the latest
let pagingStarted = false;

function connect() {
  // syncFullHistory: this is our own fresh device — it has no local history to page through
  // until WhatsApp syncs it, so pull the full history (the bot does the same). Streams in via
  // messaging-history.set; may take a minute on the first run.
  sock = makeWASocket({ version, auth: state, logger, syncFullHistory: true, getMessage: async () => undefined });
  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("messaging-history.set", ({ messages }) => ingestBatch(messages, true));
  sock.ev.on("messages.upsert", ({ messages }) => ingestBatch(messages, false)); // offline-queued / live
  sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log("Scan in WhatsApp → Linked Devices to link the sync device (one-time):");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open") {
      if (pagingStarted) return;
      pagingStarted = true;
      console.log("Connected. Waiting 8s for the initial history chunk, then paging back…");
      setTimeout(pageBack, 8_000);
    }
    if (connection === "close" && !done) {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) { console.error(`logged out — delete ${SYNC_AUTH_DIR} and re-link`); process.exit(1); }
      console.log(`connection closed (code ${code}), reconnecting…`);
      connect();
    }
  });
}

async function finish(reason) {
  if (done) return;
  done = true;
  if (!CACHED) {
    if (oldestTs > cutoff) warnings.push(`did not reach ${new Date(cutoff).toLocaleString()} — older beers may be missing.`);
    if (Date.now() - newestTs > FRESH_MS) warnings.push(`newest message received is from ${newestTs ? new Date(newestTs).toLocaleString() : "never"} — later beers are missing.`);
    if (nextHole() && !openHoles.size) warnings.push("stopped before every stretch was checked.");
    for (const h of openHoles.values()) warnings.push(`WhatsApp sent nothing for ${h}.`);
  }
  if (!CACHED) {
    for (const [n, list] of crawlByNum) crawlByNum.set(n, list.filter((e) => !revoked.has(e.wa_message_id)));
    try { addSaved(JSON.parse(readFileSync(CACHE_FILE, "utf8"))); } catch (e) { if (e.code !== "ENOENT") throw e; }
  }
  if (!CACHED && crawlByNum.size) {
    writeFileSync(CACHE_FILE, JSON.stringify({ savedAt: Date.now(), oldestTs, warnings, posts: [...crawlByNum].flatMap(([n, list]) => list.map((e) => ({ ...e, n }))) }));
  }
  console.log(`\n${reason} Reconciling ${crawlByNum.size} collected beers…`);
  await reconcile();
  const senders = FIX && !DRY ? `Fixed ${fixes} senders.` : `${mismatches} sender mismatch${mismatches === 1 ? "" : "es"}${mismatches ? " (re-run with --fix to apply)" : ""}.`;
  console.log(`${reason} ${DRY ? "Would insert" : "Inserted"} ${inserted}, held ${held}. ${senders} Covered down to ${oldestTs === Infinity ? "nothing" : new Date(oldestTs).toLocaleString()}${frontierBeer === Infinity ? "" : ` (beer #${frontierBeer})`}.`);
  console.log(`Full list: ${REPORT_FILE}`);
  for (const w of warnings) console.log(`note: ${w}`);
  console.log(bigGaps ? `WARNING: ${bigGaps} large stretch(es) of numbers are missing — see [missing] above.` : "Complete: no large stretch of numbers is missing.");
  if (!sawGroupMsg) {
    console.log("WhatsApp delivered no messages for this group — can't seed the crawl.");
    console.log("Fallback: export the chat (Settings → Export Chat, without media) into chat_exports/ and run `npm run backfill`.");
  }
  process.exit(0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Newest stretch after `cutoff` where consecutive messages are far apart, or null when covered.
// History arrives in chunks in any order, so reaching an old date does not mean all is there.
function nextHole() {
  const msgs = [...timeline.values()].sort((a, b) => b.ts - a.ts);
  for (let i = 0; i < msgs.length && msgs[i].ts > cutoff; i++) {
    const below = msgs[i + 1];
    if ((!below || msgs[i].ts - below.ts > HOLE_MS) && !checkedHoles.has(msgs[i].key.id)) return { upper: msgs[i], below };
  }
  return null;
}

async function pageBack() {
  // Paging only goes backward, so we need a current message to start from.
  for (let waited = 0; Date.now() - newestTs > FRESH_MS && waited < ANCHOR_WAIT_MS; waited += 2_000) {
    if (waited % 30_000 === 0) console.log(`[sync] waiting for a new group message (${waited / 1000}s) — send any message in the group from your phone to start, and keep WhatsApp open.`);
    await sleep(2_000);
  }
  if (!timeline.size) return finish("No anchor.");
  // Let WhatsApp push its history first. Undelivered chunks also arrive on a later connection.
  const start = Date.now();
  const inPeriod = () => [...timeline.values()].some((m) => m.ts > cutoff && m.ts < start - 60 * 60_000);
  for (let n = 0; Date.now() - start < HISTORY_WAIT_MS; n++) {
    if (inPeriod() && Date.now() - lastBatchAt > SETTLE_MS) break;
    if (n % 30 === 0) {
      const oldest = Math.min(...[...timeline.values()].map((m) => m.ts));
      console.log(`[sync] receiving history (${Math.round((Date.now() - start) / 1000)}s): ${timeline.size} messages${timeline.size ? `, back to ${new Date(oldest).toLocaleString()}` : ""} — keep WhatsApp open on your phone`);
    }
    await sleep(1_000);
    if (done) return;
  }

  let retries = 0;
  for (let pages = 0; pages < MAX_PAGES; pages++) {
    if (done) return;
    const hole = nextHole();
    if (!hole) return finish(openHoles.size ? "Finished with holes." : "Covered the whole period.");
    const { upper, below } = hole;
    const sizeBefore = timeline.size;
    const answered = new Promise((resolve) => {
      pageSignal = () => resolve(true);
      setTimeout(() => resolve(false), 15_000);
    });
    const sid = await sock.fetchMessageHistory(PAGE_SIZE, upper.key, upper.ts).catch((e) => { console.error("fetchMessageHistory failed:", e.message); return null; });
    const ok = sid ? await answered : false;
    pageSignal = null;

    if (timeline.size > sizeBefore) {
      retries = 0;
      console.log(`[sync] page ${pages + 1}: ${timeline.size} messages, filling back from ${new Date(upper.ts).toLocaleString()}`);
    } else if (ok && below) {
      retries = 0;
      checkedHoles.add(upper.key.id); // WhatsApp answered and has nothing in between: a quiet spell
    } else if (++retries > 4) {
      retries = 0;
      checkedHoles.add(upper.key.id);
      openHoles.set(upper.key.id, `${below ? new Date(below.ts).toLocaleString() : "start"} → ${new Date(upper.ts).toLocaleString()}`);
      return finish("WhatsApp is not answering history requests."); // keep what arrived; don't retry every hole
    } else {
      console.log(`[sync] no answer from WhatsApp yet, retrying (${retries}/4) — keep WhatsApp open on your phone…`);
      await sleep(3_000);
    }
  }
  finish("Hit page cap.");
}

// Global safety net so the script can never hang forever (the old bug).
setTimeout(() => finish("Global timeout."), RUN_TIMEOUT_MS);

connect();
