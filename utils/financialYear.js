import { getYmdParts, todayYmd } from './dateUtils.js';

/**
 * Computes Indian Financial Year string (April 1 to March 31), e.g. "2026-27".
 * Uses pure YYYY-MM-DD calendar date parts so timezone offsets never shift March 31 / April 1.
 * @param {Date|string} inputDate
 * @returns {string}
 */
export function getIndianFinancialYear(inputDate) {
  const parts = getYmdParts(inputDate || todayYmd()) || getYmdParts(todayYmd());
  const startYear = parts.month >= 4 ? parts.year : parts.year - 1;
  const endYearShort = String((startYear + 1) % 100).padStart(2, '0');
  return `${startYear}-${endYearShort}`;
}

/**
 * Returns start and end Date boundaries for an Indian financial year string like "2026-27".
 * @param {string} fy
 * @returns {{ startDate: Date, endDate: Date }}
 */
export function getFinancialYearBounds(fy) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(fy || '').trim());
  const startYear = match ? Number(match[1]) : new Date().getFullYear();
  const startDate = new Date(Date.UTC(startYear, 3, 1, 0, 0, 0, 0));
  const endDate = new Date(Date.UTC(startYear + 1, 2, 31, 23, 59, 59, 999));
  return { startDate, endDate };
}

/**
 * Returns YYYY-MM-DD inclusive bounds for an Indian financial year string like "2026-27".
 * @param {string} fy
 * @returns {{ startYmd: string, endYmd: string, startYear: number }}
 */
export function getFinancialYearYmdBounds(fy) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(fy || '').trim());
  const startYear = match ? Number(match[1]) : new Date().getFullYear();
  return {
    startYear,
    startYmd: `${startYear}-04-01`,
    endYmd: `${startYear + 1}-03-31`,
  };
}
