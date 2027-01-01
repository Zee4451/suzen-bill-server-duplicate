import Invoice from '../models/Invoice.js';
import Purchase from '../models/Purchase.js';
import Payment from '../models/Payment.js';
import Product from '../models/Product.js';
import StockValuation from '../models/StockValuation.js';
import { getFinancialYearYmdBounds } from './financialYear.js';
import { addDaysYmd, diffDaysYmd, normalizeYmd, todayYmd } from './dateUtils.js';
import { convertToBaseQty, normalizeUnit } from './unitHelpers.js';

export function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

export function computeDueDate(baseDate, creditDays = 30) {
  return addDaysYmd(baseDate, creditDays);
}

export function startOfDayUTC(d = new Date()) {
  const date = d instanceof Date ? d : new Date(d);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export function resolvePaymentStatus({
  totalAmount,
  paidAmount,
  dueDate,
  isCancelled = false,
  asOfDate = null,
}) {
  const total = round2(Math.max(0, Number(totalAmount) || 0));
  const paid = round2(Math.max(0, Number(paidAmount) || 0));
  const balanceDue = round2(Math.max(0, total - paid));

  if (isCancelled) {
    return { paidAmount: paid, balanceDue: 0, paymentStatus: 'Unpaid' };
  }
  if (balanceDue <= 0.005) {
    return { paidAmount: paid, balanceDue: 0, paymentStatus: 'Paid' };
  }
  const dueYmd = normalizeYmd(dueDate);
  if (dueYmd) {
    const today = normalizeYmd(asOfDate) || todayYmd();
    if (diffDaysYmd(dueYmd, today) > 0) {
      return { paidAmount: paid, balanceDue, paymentStatus: 'Overdue' };
    }
  }
  if (paid > 0.005) {
    return { paidAmount: paid, balanceDue, paymentStatus: 'Partly Paid' };
  }
  return { paidAmount: 0, balanceDue, paymentStatus: 'Unpaid' };
}

export async function recalculateInvoicePaymentStatus(invoiceId) {
  if (!invoiceId) return null;
  const invoice = await Invoice.findById(invoiceId);
  if (!invoice) return null;

  const agg = await Payment.aggregate([
    {
      $match: {
        invoiceId: invoice._id,
        type: 'receipt',
        isDeleted: false,
      },
    },
    { $group: { _id: null, totalPaid: { $sum: '$amount' } } },
  ]);

  const totalPaid = round2(agg[0]?.totalPaid || 0);
  const resolved = resolvePaymentStatus({
    totalAmount: invoice.grandTotal,
    paidAmount: totalPaid,
    dueDate: invoice.dueDate,
    isCancelled: invoice.isCancelled,
  });

  invoice.paidAmount = resolved.paidAmount;
  invoice.balanceDue = resolved.balanceDue;
  invoice.paymentStatus = resolved.paymentStatus;
  await invoice.save();
  return invoice;
}

export async function recalculatePurchasePaymentStatus(purchaseId) {
  if (!purchaseId) return null;
  const purchase = await Purchase.findById(purchaseId);
  if (!purchase) return null;

  const agg = await Payment.aggregate([
    {
      $match: {
        purchaseId: purchase._id,
        type: 'payment',
        isDeleted: false,
      },
    },
    { $group: { _id: null, totalPaid: { $sum: '$amount' } } },
  ]);

  const totalPaid = round2(agg[0]?.totalPaid || 0);
  const resolved = resolvePaymentStatus({
    totalAmount: purchase.totalAmount,
    paidAmount: totalPaid,
    dueDate: purchase.dueDate,
    isCancelled: purchase.isCancelled,
  });

  purchase.paidAmount = resolved.paidAmount;
  purchase.balanceDue = resolved.balanceDue;
  purchase.paymentStatus = resolved.paymentStatus;
  await purchase.save();
  return purchase;
}

/**
 * Computes stock summary & item-wise movement for a Financial Year
 * based on Product opening stock + active Purchases - active Invoices.
 * Converts item units (e.g. 1 DRUM = 220 LTR) to each product's base unit.
 */
export async function computeStockSummary(fy, upToDate = null) {
  const { startYmd, endYmd } = getFinancialYearYmdBounds(fy);
  const upToYmd = upToDate ? normalizeYmd(upToDate) : null;
  const effectiveEnd = upToYmd && upToYmd < endYmd ? upToYmd : endYmd;

  const [stockConfig, products, purchases, invoices] = await Promise.all([
    StockValuation.findOne({ financialYear: fy }),
    Product.find().sort({ name: 1 }),
    Purchase.find({
      isDeleted: false,
      isCancelled: false,
      purchaseDate: { $gte: startYmd, $lte: effectiveEnd },
    }),
    Invoice.find({
      isDeleted: false,
      isCancelled: false,
      invoiceDate: { $gte: startYmd, $lte: effectiveEnd },
    }),
  ]);

  const productMap = new Map();
  for (const p of products) {
    productMap.set(String(p._id), {
      productId: String(p._id),
      name: p.name,
      unit: normalizeUnit(p.unit, 'LTR'),
      unitConversions: Array.isArray(p.unitConversions) ? p.unitConversions : [],
      openingQty: Number(p.openingQty) || 0,
      openingRate: Number(p.openingRate) || 0,
      costRate: Number(p.costRate) || Number(p.openingRate) || 0,
      defaultRate: Number(p.defaultRate) || 0,
      purchasedQty: 0,
      purchasedUnitCount: 0,
      purchasedValue: 0,
      soldQty: 0,
      soldUnitCount: 0,
      soldValue: 0,
      packUnit: '',
    });
  }

  const findProductEntry = (item) => {
    if (item.productId && productMap.has(String(item.productId))) {
      return productMap.get(String(item.productId));
    }
    const lower = String(item.name || '').trim().toLowerCase();
    for (const entry of productMap.values()) {
      if (entry.name.trim().toLowerCase() === lower) {
        return entry;
      }
    }
    return null;
  };

  let totalPurchasesExclGst = 0;
  let itemizedPurchasesValue = 0;

  for (const pur of purchases) {
    totalPurchasesExclGst += Number(pur.taxableAmount) || 0;
    for (const item of pur.items || []) {
      itemizedPurchasesValue += Number(item.amount) || 0;
      const entry = findProductEntry(item);
      if (entry) {
        const baseQty = convertToBaseQty(item.quantity, item.unit || entry.unit, entry);
        entry.purchasedQty += baseQty;
        entry.purchasedValue += Number(item.amount) || 0;
        if (Number(item.unitCount) > 0) {
          entry.purchasedUnitCount += Number(item.unitCount);
          if (!entry.packUnit && item.packUnit) entry.packUnit = normalizeUnit(item.packUnit, '');
        }
      }
    }
  }

  let totalSalesExclGst = 0;
  let itemizedSalesValue = 0;
  for (const inv of invoices) {
    totalSalesExclGst += Number(inv.taxableValue) || 0;
    for (const item of inv.items || []) {
      itemizedSalesValue += Number(item.amount) || 0;
      const entry = findProductEntry(item);
      if (entry) {
        const baseQty = convertToBaseQty(item.quantity, item.unit || entry.unit, entry);
        entry.soldQty += baseQty;
        entry.soldValue += Number(item.amount) || 0;
        if (Number(item.unitCount) > 0) {
          entry.soldUnitCount += Number(item.unitCount);
          if (!entry.packUnit && item.packUnit) entry.packUnit = normalizeUnit(item.packUnit, '');
        }
      }
    }
  }

  let productOpeningTotal = 0;
  let productClosingTotal = 0;
  const productRows = [];

  for (const entry of productMap.values()) {
    const openingVal = round2(entry.openingQty * entry.openingRate);
    productOpeningTotal += openingVal;

    const availQty = entry.openingQty + entry.purchasedQty;
    const availVal = openingVal + entry.purchasedValue;
    const avgCostRate =
      availQty > 0
        ? availVal / availQty
        : entry.costRate || entry.openingRate || entry.defaultRate;

    const closingQty = Math.max(0, round2(availQty - entry.soldQty));
    const closingVal = round2(closingQty * avgCostRate);
    productClosingTotal += closingVal;

    productRows.push({
      productId: entry.productId,
      name: entry.name,
      unit: entry.unit,
      unitConversions: entry.unitConversions,
      openingQty: round2(entry.openingQty),
      openingValue: openingVal,
      purchasedQty: round2(entry.purchasedQty),
      purchasedUnitCount: round2(entry.purchasedUnitCount),
      purchasedValue: round2(entry.purchasedValue),
      soldQty: round2(entry.soldQty),
      soldUnitCount: round2(entry.soldUnitCount),
      soldValue: round2(entry.soldValue),
      closingQty,
      closingUnitCount: Math.max(0, round2(entry.purchasedUnitCount - entry.soldUnitCount)),
      packUnit: entry.packUnit || '',
      avgCostRate: round2(avgCostRate),
      closingValue: closingVal,
    });
  }

  const openingStockValue =
    stockConfig && stockConfig.openingStockValue > 0
      ? round2(stockConfig.openingStockValue)
      : round2(productOpeningTotal);

  const unallocatedPurchaseVal = Math.max(0, round2(totalPurchasesExclGst - itemizedPurchasesValue));
  const autoClosingStockValue = round2(
    Math.max(
      0,
      productClosingTotal +
        unallocatedPurchaseVal +
        Math.max(0, openingStockValue - productOpeningTotal)
    )
  );

  const useAutoClosingStock = stockConfig ? stockConfig.useAutoClosingStock : true;
  const closingStockValue =
    !useAutoClosingStock && stockConfig?.manualClosingStockValue !== null
      ? round2(stockConfig.manualClosingStockValue)
      : autoClosingStockValue;

  return {
    financialYear: fy,
    openingStockValue,
    autoClosingStockValue,
    manualClosingStockValue: stockConfig?.manualClosingStockValue ?? null,
    useAutoClosingStock,
    closingStockValue,
    totalPurchasesExclGst: round2(totalPurchasesExclGst),
    totalSalesExclGst: round2(totalSalesExclGst),
    notes: stockConfig?.notes || '',
    products: productRows,
  };
}
