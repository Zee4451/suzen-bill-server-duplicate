/**
 * Analyzes invoice serial numbers for a single financial year to find
 * duplicates, cancelled bills, and numeric sequence gaps.
 */
export function parseSerialInteger(serial) {
  const s = String(serial ?? '').trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function analyzeSerialNumbers(invoices = [], maxGapSpan = 5000) {
  const bySerial = new Map();
  let activeCount = 0;
  let cancelledCount = 0;
  let deletedCount = 0;
  const numericSet = new Set();

  for (const inv of invoices) {
    const serial = String(inv.serialNumber || '').trim();
    if (!serial) continue;

    if (inv.isDeleted) {
      deletedCount += 1;
    } else if (inv.isCancelled) {
      cancelledCount += 1;
    } else {
      activeCount += 1;
    }

    if (!inv.isDeleted) {
      if (!bySerial.has(serial)) bySerial.set(serial, []);
      bySerial.get(serial).push({
        _id: inv._id,
        serialNumber: serial,
        invoiceDate: inv.invoiceDate,
        customerName: inv.customer?.name || '',
        grandTotal: inv.grandTotal || 0,
        isCancelled: Boolean(inv.isCancelled),
      });

      const n = parseSerialInteger(serial);
      if (n !== null) numericSet.add(n);
    }
  }

  const duplicates = [];
  for (const [serialNumber, list] of bySerial.entries()) {
    if (list.length > 1) {
      duplicates.push({
        serialNumber,
        count: list.length,
        invoices: list,
      });
    }
  }
  duplicates.sort((a, b) => a.serialNumber.localeCompare(b.serialNumber, undefined, { numeric: true }));

  const nums = Array.from(numericSet).sort((a, b) => a - b);
  const minSerial = nums.length > 0 ? nums[0] : null;
  const maxSerial = nums.length > 0 ? nums[nums.length - 1] : null;
  const gaps = [];
  let gapsTruncated = false;

  if (nums.length > 1) {
    const span = maxSerial - minSerial;
    if (span <= maxGapSpan) {
      for (let i = 0; i < nums.length - 1; i += 1) {
        const cur = nums[i];
        const next = nums[i + 1];
        if (next - cur > 1) {
          for (let missing = cur + 1; missing < next; missing += 1) {
            gaps.push(String(missing));
          }
        }
      }
    } else {
      gapsTruncated = true;
      for (let i = 0; i < nums.length - 1; i += 1) {
        const cur = nums[i];
        const next = nums[i + 1];
        if (next - cur > 1) {
          const from = cur + 1;
          const to = next - 1;
          gaps.push(from === to ? String(from) : `${from}-${to}`);
        }
      }
    }
  }

  return {
    totalRecords: invoices.length,
    activeCount,
    cancelledCount,
    deletedCount,
    minSerial: minSerial !== null ? String(minSerial) : null,
    maxSerial: maxSerial !== null ? String(maxSerial) : null,
    nextSuggestedSerial: maxSerial !== null ? String(maxSerial + 1) : '1',
    duplicateCount: duplicates.length,
    duplicates,
    gapCount: gaps.length,
    gaps,
    gapsTruncated,
  };
}
