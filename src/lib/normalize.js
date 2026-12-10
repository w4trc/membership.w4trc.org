// Title-case a name, preserving hyphens and apostrophes (e.g. "O'Brien", "Mary-Jane")
export function normalizeName(str) {
  if (!str) return str;
  return str.trim().replace(/[^\s-]+/g, word =>
    word.toLowerCase()
        .replace(/(['-])([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase())
        .replace(/^./, ch => ch.toUpperCase())
  );
}

// A US amateur callsign: a prefix of K, N or W (optionally followed by a second
// letter) or AA–AL, then one digit, then a 1–3 letter suffix. "KT4ABC", "W4TRC",
// "AB1CD", "KH6XY". Exactly one digit — "KT44ABC" or "K4T4" are not callsigns.
export const US_CALLSIGN = /^(?:[KNW][A-Z]?|A[A-L])[0-9][A-Z]{1,3}$/;

export const isUsCallsign = (cs) => US_CALLSIGN.test(String(cs ?? '').trim().toUpperCase());
