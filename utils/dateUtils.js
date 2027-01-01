/**
 * Timezone-safe YYYY-MM-DD calendar date utilities.
 * Prevents UTC midnight <-> local timezone off-by-one-day bugs.
 */

export function isYmdString(val) {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim());
}

/**
 * Formats a Date in UTC to YYYY-MM-DD.
 */
export function dateToUtcYmd(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

const APP_TIME_ZONE = 'Asia/Kolkata';

/**
 * Returns today's calendar date in India Standard Time (Asia/Kolkata) as YYYY-MM-DD,
 * even if the server/PC OS timezone is set differently (e.g. UTC or PST).
 */
export function todayYmd() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: APP_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
}

/**
 * Normalizes any incoming date (YYYY-MM-DD, ISO string, DD/MM/YYYY, DD/MM/YY, or Date)
 * to a canonical YYYY-MM-DD string without timezone shifting.
 */
export function normalizeYmd(val, fallback = null) {
  if (val === null || val === undefined || val === '') return fallback;

  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? fallback : dateToUtcYmd(val);
  }

  const s = String(val).trim();
  if (!s) return fallback;

  // Exact YYYY-MM-DD or ISO timestamp prefix YYYY-MM-DDTHH:mm...
  const isoPrefix = /^(\d{4})-(\d{2})-(\d{2})(?:$|T|\s)/.exec(s);
  if (isoPrefix) {
    const [, y, m, d] = isoPrefix;
    const yr = Number(y);
    const mo = Number(m);
    const dy = Number(d);
    const check = new Date(Date.UTC(yr, mo - 1, dy));
    if (
      check.getUTCFullYear() === yr &&
      check.getUTCMonth() === mo - 1 &&
      check.getUTCDate() === dy
    ) {
      return `${y}-${m}-${d}`;
    }
  }

  // DD/MM/YY or DD/MM/YYYY or DD-MM-YYYY
  const dmy = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/.exec(s);
  if (dmy) {
    const dy = Number(dmy[1]);
    const mo = Number(dmy[2]);
    let yr = Number(dmy[3]);
    if (yr < 100) yr += 2000;
    const check = new Date(Date.UTC(yr, mo - 1, dy));
    if (
      check.getUTCFullYear() === yr &&
      check.getUTCMonth() === mo - 1 &&
      check.getUTCDate() === dy
    ) {
      return `${String(yr).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(dy).padStart(2, '0')}`;
    }
  }

  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return dateToUtcYmd(parsed);
  }

  return fallback;
}

/**
 * Adds `days` calendar days to a YYYY-MM-DD (or Date) and returns YYYY-MM-DD.
 */
export function addDaysYmd(baseVal, days = 0) {
  const baseYmd = normalizeYmd(baseVal);
  if (!baseYmd) return null;
  const [y, m, d] = baseYmd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + Math.max(0, Number(days) || 0)));
  return dateToUtcYmd(dt);
}

/**
 * Returns integer days (dateB - dateA) using pure calendar dates.
 */
export function diffDaysYmd(ymdA, ymdB) {
  const a = normalizeYmd(ymdA);
  const b = normalizeYmd(ymdB);
  if (!a || !b) return 0;
  const [y1, m1, d1] = a.split('-').map(Number);
  const [y2, m2, d2] = b.split('-').map(Number);
  const t1 = Date.UTC(y1, m1 - 1, d1);
  const t2 = Date.UTC(y2, m2 - 1, d2);
  return Math.floor((t2 - t1) / 86400000);
}

/**
 * Extracts { year, month (1-12), day } from a YYYY-MM-DD or Date.
 */
export function getYmdParts(val) {
  const ymd = normalizeYmd(val);
  if (!ymd) return null;
  const [year, month, day] = ymd.split('-').map(Number);
  return { year, month, day };
}
