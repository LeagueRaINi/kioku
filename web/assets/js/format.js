// Intl-based formatting helpers. Sizes use binary units (1 KiB = 1024 B).

const locale = navigator.language || 'en';
const UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
const numFmt = new Map();

function nf(maxDigits) {
  let f = numFmt.get(maxDigits);
  if (!f) {
    f = new Intl.NumberFormat(locale, { maximumFractionDigits: maxDigits, minimumFractionDigits: 0 });
    numFmt.set(maxDigits, f);
  }
  return f;
}

const intFmt = new Intl.NumberFormat(locale);
const dateFmt = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' });
const dateTimeFmt = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
const relFmt = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
const pctFmt = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 });

export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return '—';
  let v = Math.max(0, Number(bytes));
  let i = 0;
  while (v >= 1024 && i < UNITS.length - 1) {
    v /= 1024;
    i += 1;
  }
  // Would round up to 1,024 of this unit: roll over to the next one instead.
  if (v >= 1023.5 && i < UNITS.length - 1) {
    v /= 1024;
    i += 1;
  }
  const digits = i === 0 ? 0 : v < 10 ? 2 : v < 100 ? 1 : 0;
  return `${nf(digits).format(v)} ${UNITS[i]}`;
}

export function formatSpeed(bytesPerSec) {
  if (!bytesPerSec || !Number.isFinite(bytesPerSec)) return '—';
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatNumber(n) {
  return intFmt.format(n ?? 0);
}

export function formatPercent(fraction) {
  return pctFmt.format(Math.max(0, Math.min(1, fraction || 0)));
}

export function formatDate(ts) {
  if (!ts) return '—';
  return dateFmt.format(new Date(ts * 1000));
}

export function formatDateTime(ts) {
  if (!ts) return '—';
  return dateTimeFmt.format(new Date(ts * 1000));
}

const REL_STEPS = [
  ['year', 31536000],
  ['month', 2592000],
  ['week', 604800],
  ['day', 86400],
  ['hour', 3600],
  ['minute', 60],
];

/** "3 hours ago", "in 2 days" for unix-second timestamps. */
export function formatRelative(ts) {
  if (!ts) return '—';
  const diff = ts - Date.now() / 1000;
  const abs = Math.abs(diff);
  for (const [unit, secs] of REL_STEPS) {
    if (abs >= secs) return relFmt.format(Math.round(diff / secs), unit);
  }
  return relFmt.format(Math.round(diff), 'second');
}

/** Compact duration for ETAs: "45 s", "3 min 20 s", "2 h 05 min". */
export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const s = Math.round(seconds);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, '0')} s`;
  const hrs = Math.floor(m / 60);
  if (hrs < 48) return `${hrs} h ${String(m % 60).padStart(2, '0')} min`;
  return `${Math.floor(hrs / 24)} d ${hrs % 24} h`;
}

export const GIB = 1024 ** 3;
export const MIB = 1024 ** 2;

/** Bytes → GiB number for inputs (max 2 decimals). */
export function bytesToGiB(bytes) {
  return Math.round((bytes / GIB) * 100) / 100;
}

export function gibToBytes(gib) {
  return Math.round(Number(gib) * GIB);
}

export function pluralize(n, one, many = `${one}s`) {
  return `${formatNumber(n)} ${n === 1 ? one : many}`;
}
