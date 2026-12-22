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
import "dotenv/config";
import makeWASocket, { useMultiFileAuthState, fetchLatestBaileysVersion, proto, DisconnectReason } from "@whiskeysockets/baileys";
import qrcode from "qrcode-terminal";
import pino from "pino";
import { parseBeer, maskPhone } from "../src/parser.js";
import { insertBeers, correctBeerMember } from "../src/store.js";
import { readFileSync, writeFileSync } from "node:fs";
import { isIsolatedJump } from "../src/guard.js";
import { resolveChain } from "../src/chain.js";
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
const MAX_SKIP = 5; // same tolerance as the live bot's guard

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
const CACHE_FILE = `${SYNC_AUTH_DIR}/crawl.json`; // git-ignored with the session
const REPORT_FILE = "sync-report.txt";
const PAGE_SIZE = 50;                          // WhatsApp caps fetchMessageHistory ~50
const MAX_PAGES = SINCE ? 5000 : 500;                         // ponytail: backstop only (~25k msgs/run); cutoff + end-of-history are the real stops, export+backfill handles gaps older than LOOKBACK
const RUN_TIMEOUT_MS = (SINCE ? 60 : 10) * 60_000; // hard backstop; a long outage takes many pages
const ANCHOR_WAIT_MS = SINCE ? 5 * 60_000 : 60_000; // how long to wait for the first group message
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
let pageSignal = null; // resolves the in-flight page wait when a batch arrives
let done = false;

// Collect only — the crawl sees the same number from newest to oldest and can see duplicate
// posters; we decide the authoritative (earliest) sender once, in reconcile(), after the crawl.
function ingest(msg) {
  if (msg.key?.remoteJid !== GROUP_JID) return;
  sawGroupMsg = true;
  const msgTs = Number(msg.messageTimestamp) * 1000;
  if (msgTs < oldestTs) { oldestTs = msgTs; oldestKey = msg.key; }
  if (msgTs > newestTs) { newestTs = msgTs; }

  // Edits carry the new content in a protocol message; re-parse it.
  const proto_msg = msg.message?.protocolMessage;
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
function printRuns(label, posts) {
  const runs = [];
  for (const p of [...posts].sort((a, b) => a.ts - b.ts)) {
    const last = runs.at(-1)?.at(-1);
    if (last && Math.abs(p.n - last.n) <= MAX_SKIP) runs.at(-1).push(p); else runs.push([p]);
  }
  for (const run of runs) {
    const ns = run.map((p) => p.n), lo = Math.min(...ns), hi = Math.max(...ns);
    console.log(`[${label}] ${run.length} post${run.length === 1 ? "" : "s"} #${lo}${hi > lo ? `–#${hi}` : ""}, ${run[0].ts.toLocaleString()} → ${run.at(-1).ts.toLocaleString()}`);
  }
}

// After the crawl: per number, the earliest poster that fits the running count is ground truth.
// Insert missing beers; with --fix, correct a wrong recorded sender and fill a missing push_name.
async function reconcile() {
  const maxKnown = existing.at(-1)?.beer_number ?? 0;
  const posts = [...crawlByNum].flatMap(([n, list]) => list.map((e) => ({ ...e, n })));
  const { chosen, off, reused } = resolveChain(posts);
  const inWindow = (p) => !SINCE || p.ts.getTime() >= SINCE; // --since also limits what gets inserted
  const allNums = new Set([...known, ...chosen.keys()]);
  const report = [];
  const heldPosts = off.filter((p) => inWindow(p) && !(byNum.get(p.n)?.participant === p.participant && known.has(p.n)));
  let firstNew = null, lastNew = null;

  for (const beerNum of [...chosen.keys()].sort((a, b) => a - b)) {
    const first = chosen.get(beerNum);
    if (!known.has(beerNum)) {
      if (!inWindow(first)) continue;
      if (isIsolatedJump(beerNum, maxKnown, allNums, MAX_SKIP)) { heldPosts.push(first); continue; }
      const line = `#${beerNum} by ${first.member} @ ${first.ts.toLocaleString()}`;
      if (DRY) {
        inserted++;
        report.push(`would insert ${line}`);
      } else {
        try {
          const n = await insertBeers([{ beer_number: beerNum, member: first.member, push_name: first.pushName, participant: first.participant, ts: first.ts, raw_caption: first.raw_caption, source: "sync", wa_message_id: first.wa_message_id }]);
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
    console.log(`[fix] #${beerNum} ${what}${FIX && !DRY ? "" : "  (dry-run)"}`);
    mismatches++;
    if (FIX && !DRY) { await correctBeerMember(beerNum, { participant: first.participant ?? db.participant, pushName: first.pushName, member: first.member }); fixes++; }
  }

  held = heldPosts.length;
  const reusedPosts = reused.filter((p) => inWindow(p) && p.participant !== chosen.get(p.n).participant);
  for (const p of heldPosts) report.push(`held #${p.n} by ${p.member} @ ${p.ts.toLocaleString()} — does not fit the running count`);
  for (const p of reusedPosts) report.push(`reused #${p.n} by ${p.member} @ ${p.ts.toLocaleString()} — number already taken by ${chosen.get(p.n).member}`);
  writeFileSync(REPORT_FILE, report.join("\n") + "\n");
  if (firstNew) console.log(`[new] #${firstNew.n} (${firstNew.ts.toLocaleString()}) → #${lastNew.n} (${lastNew.ts.toLocaleString()})`);
  const newest = posts.reduce((m, p) => Math.max(m, p.ts.getTime()), 0);
  if (newest) console.log(`[newest] latest numbered photo received: ${new Date(newest).toLocaleString()}`);
  printRuns("held", heldPosts);
  printRuns("reused", reusedPosts);
}

function ingestBatch(messages) {
  for (const msg of messages) ingest(msg);
  if (pageSignal) { const r = pageSignal; pageSignal = null; r(); }
}

if (CACHED) {
  let saved;
  try { saved = JSON.parse(readFileSync(CACHE_FILE, "utf8")); }
  catch { console.error(`No saved crawl in ${CACHE_FILE} — run once without --cached first.`); process.exit(1); }
  for (const p of saved.posts) {
    const list = crawlByNum.get(p.n) ?? [];
    list.push({ ...p, ts: new Date(p.ts) });
    crawlByNum.set(p.n, list);
    if (p.n < frontierBeer) frontierBeer = p.n;
  }
  oldestTs = saved.oldestTs;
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
  sock.ev.on("messaging-history.set", ({ messages }) => ingestBatch(messages));
  sock.ev.on("messages.upsert", ({ messages }) => ingestBatch(messages)); // offline-queued / live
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
  if (!CACHED && crawlByNum.size) {
    writeFileSync(CACHE_FILE, JSON.stringify({ savedAt: Date.now(), oldestTs, posts: [...crawlByNum].flatMap(([n, list]) => list.map((e) => ({ ...e, n }))) }));
  }
  console.log(`\n${reason} Reconciling ${crawlByNum.size} collected beers…`);
  await reconcile();
  const senders = FIX && !DRY ? `Fixed ${fixes} senders.` : `${mismatches} sender mismatch${mismatches === 1 ? "" : "es"}${mismatches ? " (re-run with --fix to apply)" : ""}.`;
  console.log(`${reason} ${DRY ? "Would insert" : "Inserted"} ${inserted}, held ${held}. ${senders} Covered down to ${oldestTs === Infinity ? "nothing" : new Date(oldestTs).toLocaleString()}${frontierBeer === Infinity ? "" : ` (beer #${frontierBeer})`}.`);
  console.log(`Full list: ${REPORT_FILE}`);
  if (oldestTs > cutoff) {
    console.log(`WARNING: did not reach ${new Date(cutoff).toLocaleString()} — older beers may still be missing. Re-run with --since, or use a chat export.`);
  }
  if (!sawGroupMsg) {
    console.log("WhatsApp delivered no messages for this group — can't seed the crawl.");
    console.log("Fallback: export the chat (Settings → Export Chat, without media) into chat_exports/ and run `npm run backfill`.");
  }
  process.exit(0);
}

async function pageBack() {
  // Fresh device: full history streams in via messaging-history.set and can lag the 8s seed wait.
  // Wait up to 60s (5 min with --since: slow links lag more) for the first group message to anchor the crawl before declaring "No anchor".
  for (let waited = 0; !oldestKey && waited < ANCHOR_WAIT_MS; waited += 2_000) {
    if (waited && waited % 30_000 === 0) console.log(`[sync] no group messages yet (${waited / 1000}s) — keep WhatsApp open on your phone. Any new message in the group will also start the crawl.`);
    await new Promise((r) => setTimeout(r, 2_000));
  }
  let stalls = 0;
  for (let pages = 0; pages < MAX_PAGES; pages++) {
    if (!oldestKey || oldestTs < cutoff) return finish(oldestTs < cutoff ? "Reached cutoff." : "No anchor.");
    const anchorKey = oldestKey, anchorTs = oldestTs;
    const sid = await sock.fetchMessageHistory(PAGE_SIZE, anchorKey, anchorTs).catch((e) => { console.error("fetchMessageHistory failed:", e.message); return null; });
    if (!sid) return finish("Fetch error.");

    // Wait for the response batch (handler resolves pageSignal), or time out.
    await new Promise((resolve) => {
      pageSignal = resolve;
      setTimeout(() => { if (pageSignal === resolve) { pageSignal = null; resolve(); } }, 15_000);
    });

    if (oldestKey === anchorKey && oldestTs === anchorTs) {
      // No older messages came back. If we're still well above the cutoff, the phone's history
      // sync is probably just lagging — wait and retry a few times before concluding we hit the floor.
      if (++stalls <= 5 && oldestTs > cutoff) {
        console.log(`[sync] no older messages yet — waiting for history to stream in… (at ${frontierBeer === Infinity ? "?" : "#" + frontierBeer})`);
        await new Promise((r) => setTimeout(r, 5_000)); pages--; continue;
      }
      return finish("Reached end of available history.");
    }
    stalls = 0;
    console.log(`[sync] page ${pages + 1}/${MAX_PAGES}: back to beer ${frontierBeer === Infinity ? "?" : "#" + frontierBeer} (${new Date(oldestTs).toLocaleString()})`);
  }
  finish("Hit page cap.");
}

// Global safety net so the script can never hang forever (the old bug).
setTimeout(() => finish("Global timeout."), RUN_TIMEOUT_MS);

connect();
