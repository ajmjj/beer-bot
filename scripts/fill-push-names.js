// Backfill push_name (and the masked member name) for beers that were posted
// without a WhatsApp display name, using a push_name already known for the same
// participant — either from another beer, or from the members table (names
// learned via contacts.update/phoneNumberShare never land on a beer row
// directly). Beers whose participant has no name anywhere are written to
// missing-push-names.md for manual follow-up.
//
// Read-only by default; pass --apply to write. Idempotent.
// --export=_chat.txt (repeatable) also takes names from a chat export: people's own WhatsApp names
// are used, names from the exporter's address book are only listed unless --contacts is given.
// Usage: node scripts/fill-push-names.js [--export=_chat.txt]... [--contacts] [--apply]
import "dotenv/config";
import { readFileSync, writeFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { parseBeer } from "../src/parser.js";
import { parseExportPosts, namesFromExport } from "../src/export-merge.js";

const APPLY = process.argv.includes("--apply");
const CONTACTS = process.argv.includes("--contacts");
const EXPORTS = process.argv.filter((a) => a.startsWith("--export=")).map((a) => a.slice(9));
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false } });

// Mirror of the DB's mask_phone(): used to tell whether `member` is just the
// anonymised participant number (a placeholder we can replace) vs a real name.
function maskPhone(m) {
  if (!m) return m;
  const digits = m.replace(/[^0-9]/g, "");
  if (/[a-zA-Z~]/.test(m) || digits.length < 8) return m;
  const mid = digits.length - 8;
  return (m[0] === "+" ? "+" : "") + digits.slice(0, 4) + "x".repeat(mid) + digits.slice(-4);
}

const rows = [];
for (let from = 0; ; from += 1000) {
  const { data, error } = await supabase.from("beers").select("beer_number, member, push_name, participant, ts, raw_caption").order("beer_number", { ascending: true }).range(from, from + 999);
  if (error) { console.error(error.message); process.exit(1); }
  rows.push(...data);
  if (data.length < 1000) break;
}

// participant -> most recent known push_name, by ts (not beer_number — gap-fills
// and catch-up inserts can land out of numeric order).
const pushFor = {};
for (const r of [...rows].sort((a, b) => new Date(a.ts) - new Date(b.ts))) {
  if (r.participant && r.push_name) pushFor[r.participant] = r.push_name;
}

// Second source: the members table, kept current by contacts.update/phoneNumberShare/
// live messages — catches names that reached members but never got attached to a beer.
const { data: members, error: memErr } = await supabase.from("members").select("participant, member, push_name");
if (memErr) { console.error(memErr.message); process.exit(1); }
const memberNameFor = {};
for (const m of members) {
  const name = m.push_name || (m.member !== maskPhone(m.participant) ? m.member : null);
  if (name) memberNameFor[m.participant] = name;
}

// Third source, only for people with no name anywhere else.
const exportNameFor = {};
if (EXPORTS.length) {
  // Corrected beers are stored under another number than the one posted, so match on the caption.
  const beers = rows.map((r) => ({ participant: r.participant, n: parseBeer(r.raw_caption) ?? r.beer_number, ts: new Date(r.ts) }));
  const found = new Map();
  for (const file of EXPORTS) {
    for (const [id, v] of namesFromExport(parseExportPosts(readFileSync(file, "utf8")), beers)) {
      if (!found.has(id) || (v.isPushName && !found.get(id).isPushName)) found.set(id, v);
    }
  }
  const count = {};
  for (const r of rows) if (r.push_name == null && r.participant && !pushFor[r.participant] && !memberNameFor[r.participant]) count[r.participant] = (count[r.participant] ?? 0) + 1;
  for (const [id, beersOf] of Object.entries(count).sort((a, b) => b[1] - a[1])) {
    const v = found.get(id);
    const use = v && (v.isPushName || CONTACTS);
    if (use) exportNameFor[id] = v.name;
    console.log(`[export] ${maskPhone(id)} (${beersOf} beers): ${!v ? "no name found" : `${v.name}${v.isPushName ? "" : use ? " (from your contacts)" : " (from your contacts — skipped, add --contacts to use)"}`}`);
  }
}

const nullPush = rows.filter((r) => r.push_name == null);
const fixable = [];
const missing = [];
for (const r of nullPush) {
  const name = r.participant ? (pushFor[r.participant] || memberNameFor[r.participant] || exportNameFor[r.participant]) : undefined;
  if (name) fixable.push({ ...r, name });
  else missing.push(r);
}

console.log(`${nullPush.length} beers with NULL push_name: ${fixable.length} resolvable, ${missing.length} unmatched.`);

let updated = 0;
for (const r of fixable) {
  const placeholder = r.member == null || r.member === r.participant || r.member === maskPhone(r.participant);
  const patch = { push_name: r.name };
  if (placeholder) patch.member = r.name; // only overwrite the anonymised number, never a real/registered name
  if (!APPLY && EXPORTS.length) continue; // the per-person list above is the preview
  if (!APPLY) { console.log(`  would set #${r.beer_number} push_name=${JSON.stringify(r.name)}${placeholder ? ` member=${JSON.stringify(r.name)}` : ` (keep member ${JSON.stringify(r.member)})`}`); continue; }
  const { error } = await supabase.from("beers").update(patch).eq("beer_number", r.beer_number);
  if (error) { console.error(`  #${r.beer_number} failed: ${error.message}`); continue; }
  updated++;
}

const md = [
  "# Beers with no resolvable push_name",
  "",
  `Generated ${new Date().toISOString().slice(0, 10)} — ${missing.length} beer(s) whose participant has no push_name on any other beer, so the real name is unknown.`,
  "",
  "| Beer # | Participant ID | Current member |",
  "| ------ | -------------- | -------------- |",
  ...missing.map((r) => `| ${r.beer_number} | ${r.participant ?? "(none)"} | ${r.member ?? ""} |`),
  "",
].join("\n");
writeFileSync("missing-push-names.md", md);

console.log(APPLY ? `Applied: updated ${updated} beers. Wrote missing-push-names.md (${missing.length}).` : `Dry run. Wrote missing-push-names.md (${missing.length}). Re-run with --apply to update.`);
