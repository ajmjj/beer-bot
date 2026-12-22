// Decide what the live handler does with a beer number relative to the known max.
// Pure + side-effect-free so it can be unit-checked without a socket or DB.
//
//   "pass"    — within MAX_SKIP of max: insert it (and clear any held value).
//   "hold"    — runs ahead of max with nothing corroborating: quarantine, don't insert yet.
//   "confirm" — runs ahead of max but a held value is within MAX_SKIP: a real offline
//               jump, not a typo — insert the held value, then this one.
import { fileURLToPath } from "node:url";

export function guardDecision(beerNumber, maxKnown, pendingHigh, maxSkip) {
  if (beerNumber <= maxKnown + maxSkip) return "pass";
  if (pendingHigh && Math.abs(beerNumber - pendingHigh.beer_number) <= maxSkip) return "confirm";
  return "hold";
}

// Bulk catch-up version of the guard: a number beyond the recorded max that has no other
// beer within maxSkip of it is a typo (e.g. 99999), not part of the chain.
export function isIsolatedJump(beerNumber, maxKnown, allNumbers, maxSkip) {
  if (beerNumber <= maxKnown + maxSkip) return false;
  for (let d = 1; d <= maxSkip; d++) {
    if (allNumbers.has(beerNumber - d) || allNumbers.has(beerNumber + d)) return false;
  }
  return true;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const assert = (c, m) => { if (!c) { console.error("FAIL:", m); process.exit(1); } };
  assert(guardDecision(883, 880, null, 5) === "pass", "in range should pass");
  assert(guardDecision(885, 880, null, 5) === "pass", "exactly at threshold should pass");
  assert(guardDecision(999, 880, null, 5) === "hold", "first over-threshold should hold");
  assert(guardDecision(1000, 880, { beer_number: 999 }, 5) === "confirm", "nearby second should confirm");
  assert(guardDecision(2000, 880, { beer_number: 999 }, 5) === "hold", "far-from-held should re-hold");
  // confirm is order-independent: held could be higher than the new one
  assert(guardDecision(996, 880, { beer_number: 1000 }, 5) === "confirm", "held-higher nearby should confirm");
  assert(isIsolatedJump(99999, 880, new Set([880, 99999]), 5), "lone far number is isolated");
  assert(!isIsolatedJump(950, 880, new Set([880, 949, 950]), 5), "neighboured number is not");
  assert(!isIsolatedJump(884, 880, new Set([880, 884]), 5), "near max is not");
  console.log("guard self-check passed");
}
