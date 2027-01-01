function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

/**
 * Builds an HSN/SAC tax summary from invoice items.
 * Falls back cleanly to invoice-level GST rate when items don't specify per-item gstRate.
 */
export function buildHsnSummary(invoice) {
  const taxType = invoice?.taxType === 'IGST' ? 'IGST' : 'CGST_SGST';
  const invoiceRate =
    taxType === 'IGST'
      ? Math.max(0, Number(invoice?.igstRate) || 0)
      : round2(
          Math.max(0, Number(invoice?.cgstRate) || 0) +
            Math.max(0, Number(invoice?.sgstRate) || 0)
        );

  const items = Array.isArray(invoice?.items) ? invoice.items : [];
  const subTotal = round2(items.reduce((s, it) => s + (Number(it.amount) || 0), 0));
  const hammaliFreight = round2(Math.max(0, Number(invoice?.hammaliFreight) || 0));

  const groups = new Map();

  for (const item of items) {
    const hsn = String(item.hsnCode || '').trim() || 'NA';
    const unit = String(item.unit || 'LTR').trim().toUpperCase() || 'LTR';
    const itemRate =
      item.gstRate !== null && item.gstRate !== undefined && item.gstRate !== ''
        ? Math.max(0, Number(item.gstRate) || 0)
        : invoiceRate;
    const key = `${hsn}|${unit}|${itemRate}`;
    const baseAmt = round2(Number(item.amount) || 0);
    // Proportionally allocate hammali/freight across items for accurate taxable value
    const freightShare =
      hammaliFreight > 0 && subTotal > 0 ? round2((hammaliFreight * baseAmt) / subTotal) : 0;
    const taxableValue = round2(baseAmt + freightShare);

    if (!groups.has(key)) {
      groups.set(key, {
        hsnCode: hsn,
        uqc: unit,
        gstRate: itemRate,
        totalQuantity: 0,
        taxableValue: 0,
        cgstAmount: 0,
        sgstAmount: 0,
        igstAmount: 0,
        totalTax: 0,
      });
    }

    const g = groups.get(key);
    g.totalQuantity = round2(g.totalQuantity + (Number(item.quantity) || 0));
    g.taxableValue = round2(g.taxableValue + taxableValue);
  }

  const rows = [];
  for (const g of groups.values()) {
    if (taxType === 'IGST') {
      g.igstAmount = round2((g.taxableValue * g.gstRate) / 100);
      g.totalTax = g.igstAmount;
    } else {
      const half = g.gstRate / 2;
      g.cgstAmount = round2((g.taxableValue * half) / 100);
      g.sgstAmount = round2((g.taxableValue * half) / 100);
      g.totalTax = round2(g.cgstAmount + g.sgstAmount);
    }
    rows.push(g);
  }

  return rows;
}

/**
 * Checks whether any invoice item specifies a custom per-item gstRate.
 */
export function hasPerItemGstRates(items = []) {
  return (
    Array.isArray(items) &&
    items.some(
      (it) =>
        it &&
        it.gstRate !== null &&
        it.gstRate !== undefined &&
        it.gstRate !== '' &&
        Number.isFinite(Number(it.gstRate))
    )
  );
}

/**
 * Computes tax totals supporting both uniform invoice-level rates (existing behavior)
 * and optional per-item gstRate overrides.
 */
export function computeGstBreakdown({ items, subTotal, hammaliFreight, taxType, cgstRate, sgstRate, igstRate }) {
  const taxableValue = round2(subTotal + hammaliFreight);
  const usePerItem = hasPerItemGstRates(items);

  if (!usePerItem) {
    const cRate = taxType === 'CGST_SGST' ? Math.max(0, Number(cgstRate) || 0) : 0;
    const sRate = taxType === 'CGST_SGST' ? Math.max(0, Number(sgstRate) || 0) : 0;
    const iRate = taxType === 'IGST' ? Math.max(0, Number(igstRate) || 0) : 0;
    const cgstAmount = taxType === 'CGST_SGST' ? round2((taxableValue * cRate) / 100) : 0;
    const sgstAmount = taxType === 'CGST_SGST' ? round2((taxableValue * sRate) / 100) : 0;
    const igstAmount = taxType === 'IGST' ? round2((taxableValue * iRate) / 100) : 0;
    return {
      taxableValue,
      cgstRate: cRate,
      cgstAmount,
      sgstRate: sRate,
      sgstAmount,
      igstRate: iRate,
      igstAmount,
      hsnSummary: buildHsnSummary({
        items,
        hammaliFreight,
        taxType,
        cgstRate: cRate,
        sgstRate: sRate,
        igstRate: iRate,
      }),
    };
  }

  const hsnSummary = buildHsnSummary({
    items,
    hammaliFreight,
    taxType,
    cgstRate,
    sgstRate,
    igstRate,
  });

  const cgstAmount = round2(hsnSummary.reduce((s, r) => s + r.cgstAmount, 0));
  const sgstAmount = round2(hsnSummary.reduce((s, r) => s + r.sgstAmount, 0));
  const igstAmount = round2(hsnSummary.reduce((s, r) => s + r.igstAmount, 0));
  const effectiveTotalRate =
    taxableValue > 0
      ? round2(((cgstAmount + sgstAmount + igstAmount) / taxableValue) * 100)
      : 0;

  return {
    taxableValue,
    cgstRate: taxType === 'CGST_SGST' ? round2(effectiveTotalRate / 2) : 0,
    cgstAmount,
    sgstRate: taxType === 'CGST_SGST' ? round2(effectiveTotalRate / 2) : 0,
    sgstAmount,
    igstRate: taxType === 'IGST' ? effectiveTotalRate : 0,
    igstAmount,
    hsnSummary,
  };
}
