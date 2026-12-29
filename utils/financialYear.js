/**
 * Computes Indian Financial Year string (April 1 to March 31), e.g. "2026-27".
 * @param {Date|string} inputDate
 * @returns {string}
 */
export function getIndianFinancialYear(inputDate = new Date()) {
  const date = inputDate instanceof Date ? inputDate : new Date(inputDate);
  if (Number.isNaN(date.getTime())) {
    const now = new Date();
    return getIndianFinancialYear(now);
  }

  const month = date.getUTCMonth(); // 0 = Jan, 3 = Apr
  const year = date.getUTCFullYear();
  const startYear = month >= 3 ? year : year - 1;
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
