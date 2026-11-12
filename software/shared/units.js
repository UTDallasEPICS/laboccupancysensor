// Length entry and display. Internally everything is millimetres.

export const MM_PER_FT = 304.8;
export const MM_PER_IN = 25.4;

// Accepts 3.8, 3.8m, 380cm, 3800mm, 12.5, 12', 12'6", 12' 6, 12ft 6in, 150in.
// A bare number is in the current unit (metres, or feet when imperial).
export function parseLen(str, imperial) {
  const t = String(str).trim().toLowerCase().replace(/\s+/g, " ");
  if (!t) return NaN;
  const num = "(\\d+(?:\\.\\d+)?|\\.\\d+)";
  let m;
  if ((m = t.match(new RegExp(`^${num} ?(m|cm|mm)$`)))) return Number(m[1]) * { m: 1000, cm: 10, mm: 1 }[m[2]];
  if ((m = t.match(new RegExp(`^${num} ?(?:'|ft|feet|foot)(?: ?${num} ?(?:"|''|in|inch|inches)?)?$`))))
    return Number(m[1]) * MM_PER_FT + (m[2] ? Number(m[2]) * MM_PER_IN : 0);
  if ((m = t.match(new RegExp(`^${num} ?(?:"|in|inch|inches)$`)))) return Number(m[1]) * MM_PER_IN;
  if ((m = t.match(new RegExp(`^${num}$`)))) return Number(m[1]) * (imperial ? MM_PER_FT : 1000);
  return NaN;
}

export function fmtLen(mm, imperial, metricDigits = 2) {
  if (!imperial) return (mm / 1000).toFixed(metricDigits) + " m";
  let ft = Math.floor(mm / MM_PER_FT), inch = Math.round((mm - ft * MM_PER_FT) / MM_PER_IN);
  if (inch === 12) { ft++; inch = 0; }
  return `${ft}' ${inch}"`;
}

export function fmtDuration(ms) {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : m ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}
