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
    if (n !== null) posts.push({ n, ts: row.ts, name: row.member, raw_caption: row.body });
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
  console.log("export-merge self-check passed");
}
