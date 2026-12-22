// Decide which post owns each beer number, using the group's running count.
// People mistype (…35365, 36366, 36367…) and the chat later corrects itself, so neither
// "first poster wins" nor "has neighbours" is enough. The longest run of posts whose numbers
// rise over time is the real count; a post is accepted only if it is within `tolerance` of it.
import { fileURLToPath } from "node:url";

// posts: [{ n, ts: ms }] (extra fields kept). Returns:
//   chosen: Map(n -> post)  earliest accepted post per number
//   off:    posts too far from the running count (mistyped numbers)
//   reused: accepted posts whose number an earlier accepted post already has
export function resolveChain(posts, tolerance = 100) {
  const sorted = [...posts].sort((a, b) => a.ts - b.ts || a.n - b.n);

  // Longest strictly increasing subsequence (patience sorting, O(n log n)).
  const tails = [], prev = new Array(sorted.length).fill(-1);
  sorted.forEach((p, i) => {
    let lo = 0, hi = tails.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[tails[m]].n < p.n) lo = m + 1; else hi = m; }
    if (lo) prev[i] = tails[lo - 1];
    tails[lo] = i;
  });
  const onChain = new Set();
  for (let i = tails.at(-1) ?? -1; i !== -1; i = prev[i]) onChain.add(i);

  // Upper bound for each position: the next chain number after it.
  const next = new Array(sorted.length);
  for (let i = sorted.length - 1, after = Infinity; i >= 0; i--) { next[i] = after; if (onChain.has(i)) after = sorted[i].n; }

  const chosen = new Map(), off = [], reused = [];
  let before = -Infinity;
  sorted.forEach((p, i) => {
    if (onChain.has(i)) before = p.n;
    const distance = onChain.has(i) ? 0 : Math.max(before - p.n, p.n - next[i], 0);
    if (distance > tolerance) off.push(p);
    else if (chosen.has(p.n)) reused.push(p);
    else chosen.set(p.n, p);
  });
  return { chosen, off, reused };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const assert = (await import("node:assert")).default;
  let t = 0;
  const run = (a, b, tag) => Array.from({ length: b - a + 1 }, (_, i) => ({ n: a + i, ts: ++t, tag }));
  // Block mistyped +1000 whose numbers the count reaches for real later, then a +1000 block it never reaches.
  let r = resolveChain([...run(4000, 4889), ...run(5890, 5896, "typo"), ...run(4890, 5365), ...run(6366, 6395, "typo"), ...run(5366, 5990)]);
  assert.equal(r.off.length, 37);
  assert(r.off.every((p) => p.tag === "typo"));
  assert.equal(r.chosen.get(5891).tag, undefined, "later real poster beats the earlier typo");
  assert(!r.chosen.has(6366));
  assert.equal(r.chosen.size, 1991);
  // Count reset by 100: earliest poster keeps the number, the repeats are reported.
  r = resolveChain([...run(1, 438), ...run(339, 438, "again"), ...run(439, 500)]);
  assert.equal(r.reused.length, 100);
  assert(r.reused.every((p) => p.tag === "again"));
  // Slightly late / out-of-order posts are normal.
  r = resolveChain([{ n: 10, ts: 1 }, { n: 12, ts: 2 }, { n: 11, ts: 3 }, { n: 13, ts: 4 }]);
  assert.equal(r.chosen.size, 4);
  assert.equal(resolveChain([]).chosen.size, 0);
  console.log("chain self-check passed");
}
