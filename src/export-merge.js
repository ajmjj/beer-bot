// Combine a WhatsApp chat export with crawled messages. The export is often more complete but
// only has display names; crawled messages (and stored beers) have the participant id. Posts that
// appear in both teach us which id a name belongs to.
import { fileURLToPath } from "node:url";
import { parseExportLine, parseBeer } from "./parser.js";

const MEDIA = /\bomitted\b|<attached:/i;

export function parseExportPosts(text) {
  const posts = [];
  for (const line of text.split(/\r?\n/)) {
    const row = parseExportLine(line);
    const n = row && MEDIA.test(row.body) ? parseBeer(row.body) : null; // a beer is a number on a photo/video
    if (n !== null) posts.push({ n, ts: row.ts, name: row.member, raw_caption: row.body, isPushName: /\]\s[\u200e\u200f\u202a-\u202e]*~/.test(line) });
  }
  return posts;
}

// crawled/stored: [{ n, ts: Date, participant }]. Returns the export-only posts, with participant
// set when the name reliably maps to one id, else null (never guess between two people).
export function exportOnlyPosts(exported, crawled, stored) {
  const index = new Map();
  for (const p of [...crawled, ...stored]) {
    if (!p.participant) continue;
    const list = index.get(p.n) ?? [];
    list.push(p);
    index.set(p.n, list);
  }
  const sameMoment = (a, b) => Math.abs(a.ts - b.ts) <= 1500;
  const votes = new Map(); // name -> Map(participant -> count)
  for (const e of exported) {
    const ids = new Set((index.get(e.n) ?? []).filter((p) => sameMoment(p, e)).map((p) => p.participant));
    if (ids.size !== 1) continue;
    const v = votes.get(e.name) ?? new Map();
    const [id] = ids;
    v.set(id, (v.get(id) ?? 0) + 1);
    votes.set(e.name, v);
  }
  const resolve = (name) => {
    const v = [...(votes.get(name) ?? [])].sort((a, b) => b[1] - a[1]);
    if (!v.length) return null;
    const total = v.reduce((s, [, c]) => s + c, 0);
    return v[0][1] / total >= 0.95 ? v[0][0] : null;
  };
  const crawledAt = new Map();
  for (const p of crawled) (crawledAt.get(p.n) ?? crawledAt.set(p.n, []).get(p.n)).push(p);
  return exported
    .filter((e) => !(crawledAt.get(e.n) ?? []).some((p) => sameMoment(p, e)))
    .map((e) => {
      const participant = resolve(e.name);
      // Name = your address book's, so don't publish it: store the id; fill-push-names adds the known name.
      return { n: e.n, ts: e.ts, participant, member: participant ?? e.name, pushName: null, raw_caption: e.raw_caption, wa_message_id: null, source: "export", unresolved: !participant };
    });
}

// participant -> { name, isPushName } for ids whose posts appear in an export at the same number and
// second. isPushName: the person's own WhatsApp name ("~ Name"); otherwise it is the exporter's
// address-book name, which should not be published without a look.
export function namesFromExport(exported, beers) {
  const index = new Map();
  for (const b of beers) if (b.participant) (index.get(b.n) ?? index.set(b.n, []).get(b.n)).push(b);
  const votes = new Map();
  for (const e of exported) {
    if (!/\p{L}/u.test(e.name)) continue; // a bare phone number is not a name
    const ids = new Set((index.get(e.n) ?? []).filter((b) => Math.abs(b.ts - e.ts) <= 1500).map((b) => b.participant));
    if (ids.size !== 1) continue;
    const [id] = ids;
    const v = votes.get(id) ?? votes.set(id, new Map()).get(id);
    const k = `${e.isPushName ? 1 : 0}|${e.name}`;
    v.set(k, (v.get(k) ?? 0) + 1);
  }
  const out = new Map();
  for (const [id, v] of votes) {
    const [k] = [...v].sort((a, b) => b[0][0] - a[0][0] || b[1] - a[1])[0]; // own name first, then most used
    out.set(id, { name: k.slice(2), isPushName: k[0] === "1" });
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const assert = (await import("node:assert")).default;
  const at = (s) => new Date(1e12 + s * 1000);
  const ex = [["Ann", 1], ["Bob", 2], ["Sam", 3], ["Sam", 4], ["Ann", 5], ["Sam", 6], ["New", 7]].map(([name, n]) => ({ n, ts: at(n), name, raw_caption: String(n) }));
  const seen = [["a", 1], ["b", 2], ["s1", 3], ["s2", 4]].map(([participant, n]) => ({ n, ts: at(n), participant }));
  const out = exportOnlyPosts(ex, seen.slice(0, 2), seen.slice(2));
  assert.deepEqual(out.map((p) => [p.n, p.participant]), [[3, null], [4, null], [5, "a"], [6, null], [7, null]]);
  const posts = parseExportPosts("[22/12/2026, 20:51:01] ~ Felix: 36036 \u200e<attached: x.jpg>\n[22/12/2026, 20:51:02] Bo: 12\n");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].name, "Felix");
  assert.equal(posts[0].isPushName, true);
  const names = namesFromExport([
    { n: 1, ts: at(1), name: "Mum", isPushName: false }, { n: 2, ts: at(2), name: "Eva", isPushName: true },
    { n: 3, ts: at(3), name: "+49 151 23456789", isPushName: false }, { n: 4, ts: at(4), name: "Boss", isPushName: false },
  ], [["e", 1], ["e", 2], ["p", 3], ["b", 4]].map(([participant, n]) => ({ participant, n, ts: at(n) })));
  assert.deepEqual([...names], [["e", { name: "Eva", isPushName: true }], ["b", { name: "Boss", isPushName: false }]]);
  console.log("export-merge self-check passed");
}
