import express from 'express';
import Invoice from '../models/Invoice.js';
import Purchase from '../models/Purchase.js';
import Expense from '../models/Expense.js';
import Payment from '../models/Payment.js';
import Product from '../models/Product.js';
import Settings from '../models/Settings.js';
import { protect, requireOwner } from '../middleware/auth.js';
import { getIndianFinancialYear, getFinancialYearYmdBounds } from '../utils/financialYear.js';
import { diffDaysYmd, getYmdParts, normalizeYmd, todayYmd } from '../utils/dateUtils.js';
import { convertToBaseQty, normalizeUnit } from '../utils/unitHelpers.js';
import {
  computeDueDate,
  computeStockSummary,
  resolvePaymentStatus,
  round2,
} from '../utils/accountingHelpers.js';

const router = express.Router();

const FY_MONTHS = [
  { month: 4, label: 'Apr' },
  { month: 5, label: 'May' },
  { month: 6, label: 'Jun' },
  { month: 7, label: 'Jul' },
  { month: 8, label: 'Aug' },
  { month: 9, label: 'Sep' },
  { month: 10, label: 'Oct' },
  { month: 11, label: 'Nov' },
  { month: 12, label: 'Dec' },
  { month: 1, label: 'Jan' },
  { month: 2, label: 'Feb' },
  { month: 3, label: 'Mar' },
];

// GET /api/dashboard?fy=2026-27&month=
router.get('/', protect, requireOwner, async (req, res) => {
  try {
    const today = todayYmd();
    const currentFY = getIndianFinancialYear(today);
    const fy = String(req.query.fy || currentFY).trim();
    const monthParam = req.query.month ? Number(req.query.month) : null;
    const { startYmd, endYmd } = getFinancialYearYmdBounds(fy);

    const [
      fyInvoices,
      fyPurchases,
      fyExpenses,
      fyPayments,
      allPaymentsCashBank,
      allExpensesCashBank,
      recentBills,
      distinctInvoiceFYs,
      distinctPurchaseFYs,
      stockSummary,
      productsMeta,
      settingsDoc,
    ] = await Promise.all([
      Invoice.find({
        isDeleted: false,
        isCancelled: { $ne: true },
        invoiceDate: { $gte: startYmd, $lte: endYmd },
      })
        .select('serialNumber customer invoiceDate dueDate grandTotal taxableValue totalBeforeTax hammaliFreight cgstAmount sgstAmount igstAmount paidAmount financialYear items')
        .lean(),
      Purchase.find({
        isDeleted: false,
        isCancelled: { $ne: true },
        purchaseDate: { $gte: startYmd, $lte: endYmd },
      })
        .select('billNumber supplierName purchaseDate description taxableAmount cgstAmount sgstAmount igstAmount itcEligible totalAmount paidAmount balanceDue paymentStatus')
        .sort({ purchaseDate: -1 })
        .lean(),
      Expense.find({
        isDeleted: false,
        expenseDate: { $gte: startYmd, $lte: endYmd },
      })
        .select('expenseDate category description paidTo amount paymentMode')
        .sort({ expenseDate: -1 })
        .lean(),
      Payment.find({
        isDeleted: false,
        paymentDate: { $gte: startYmd, $lte: endYmd },
      })
        .select('type partyName paymentDate amount mode invoiceSerial purchaseBillNumber')
        .sort({ paymentDate: -1 })
        .lean(),
      Payment.find({ isDeleted: false })
        .select('type amount mode paymentDate')
        .lean(),
      Expense.find({ isDeleted: false })
        .select('amount paymentMode expenseDate')
        .lean(),
      Invoice.find({ isDeleted: false, isCancelled: { $ne: true } })
        .select('serialNumber purchaseOrderNumber vehicleNumber showVehicleNumber customer invoiceDate grandTotal paidAmount balanceDue paymentStatus financialYear')
        .sort({ financialYear: -1, serialNumeric: -1, invoiceDate: -1, createdAt: -1 })
        .limit(6)
        .lean(),
      Invoice.distinct('financialYear', { isDeleted: false, isCancelled: { $ne: true } }),
      Purchase.distinct('financialYear', { isDeleted: false, isCancelled: { $ne: true } }),
      computeStockSummary(fy),
      Product.find().select('name unit unitConversions minStockLevel').lean(),
      Settings.findOne({ key: 'company_settings' }).select('lowStockDefault').lean(),
    ]);

    const productById = new Map(productsMeta.map((p) => [String(p._id), p]));
    const productByName = new Map(
      productsMeta.map((p) => [String(p.name || '').trim().toLowerCase(), p])
    );

    const matchesMonth = (dateVal) => {
      if (!monthParam) return true;
      const parts = getYmdParts(dateVal);
      return parts ? parts.month === monthParam : false;
    };

    // 1. Monthly Series across the full FY (Apr - Mar)
    const monthMap = new Map(
      FY_MONTHS.map((m) => [
        m.month,
        { month: m.month, label: m.label, sales: 0, gst: 0, purchases: 0, expenses: 0, count: 0 },
      ])
    );

    // 2. Sales, GST, Receivables Ageing (filtered by optional monthParam for KPIs & GST Payable)
    let totalSales = 0;
    let totalTaxable = 0;
    let totalCgst = 0;
    let totalSgst = 0;
    let totalIgst = 0;
    let salesExclGst = 0;
    let salesToday = 0;
    let salesTodayCount = 0;
    let filteredInvoiceCount = 0;

    const ageing = {
      totalPending: 0,
      totalOverdue: 0,
      totalCollected: 0,
      totalAdvances: 0,
      overdueBillsCount: 0,
      pendingBillsCount: 0,
      bucket0_30: 0,
      bucket31_60: 0,
      bucket61_90: 0,
      bucket90Plus: 0,
    };

    const topCustomerMap = new Map();
    const topProductMap = new Map();

    for (const inv of fyInvoices) {
      const grand = Number(inv.grandTotal) || 0;
      const taxable = Number(inv.taxableValue) || 0;
      const cgst = Number(inv.cgstAmount) || 0;
      const sgst = Number(inv.sgstAmount) || 0;
      const igst = Number(inv.igstAmount) || 0;
      const invGst = cgst + sgst + igst;
      const excl =
        Number(inv.taxableValue) ||
        round2((Number(inv.totalBeforeTax) || 0) + (Number(inv.hammaliFreight) || 0));

      const invYmd = normalizeYmd(inv.invoiceDate);
      const parts = getYmdParts(invYmd);
      if (parts) {
        const mEntry = monthMap.get(parts.month);
        if (mEntry) {
          mEntry.sales = round2(mEntry.sales + grand);
          mEntry.gst = round2(mEntry.gst + invGst);
          mEntry.count += 1;
        }
      }

      if (invYmd === today) {
        salesToday = round2(salesToday + grand);
        salesTodayCount += 1;
      }

      if (!matchesMonth(invYmd)) {
        continue;
      }

      filteredInvoiceCount += 1;
      totalSales = round2(totalSales + grand);
      totalTaxable = round2(totalTaxable + taxable);
      totalCgst = round2(totalCgst + cgst);
      totalSgst = round2(totalSgst + sgst);
      totalIgst = round2(totalIgst + igst);
      salesExclGst = round2(salesExclGst + excl);

      const dueDate = normalizeYmd(inv.dueDate) || computeDueDate(invYmd, 30);
      const statusInfo = resolvePaymentStatus({
        totalAmount: grand,
        paidAmount: inv.paidAmount || 0,
        dueDate,
        isCancelled: false,
      });

      ageing.totalCollected = round2(ageing.totalCollected + (Number(inv.paidAmount) || 0));
      if (statusInfo.balanceDue > 0.005) {
        ageing.totalPending = round2(ageing.totalPending + statusInfo.balanceDue);
        ageing.pendingBillsCount += 1;
        if (statusInfo.paymentStatus === 'Overdue') {
          ageing.totalOverdue = round2(ageing.totalOverdue + statusInfo.balanceDue);
          ageing.overdueBillsCount += 1;
        }
        const days = Math.max(0, diffDaysYmd(invYmd, today));
        if (days <= 30) ageing.bucket0_30 = round2(ageing.bucket0_30 + statusInfo.balanceDue);
        else if (days <= 60) ageing.bucket31_60 = round2(ageing.bucket31_60 + statusInfo.balanceDue);
        else if (days <= 90) ageing.bucket61_90 = round2(ageing.bucket61_90 + statusInfo.balanceDue);
        else ageing.bucket90Plus = round2(ageing.bucket90Plus + statusInfo.balanceDue);
      }

      const custName = inv.customer?.name || 'Unknown';
      const custEntry = topCustomerMap.get(custName) || {
        name: custName,
        gstin: inv.customer?.gstin || '',
        totalRevenue: 0,
        billCount: 0,
      };
      custEntry.totalRevenue = round2(custEntry.totalRevenue + grand);
      custEntry.billCount += 1;
      topCustomerMap.set(custName, custEntry);

      for (const item of inv.items || []) {
        const prodName = item.name || 'Unknown';
        const prod =
          (item.productId && productById.get(String(item.productId))) ||
          productByName.get(prodName.trim().toLowerCase()) ||
          null;
        const baseUnit = prod ? normalizeUnit(prod.unit, 'LTR') : normalizeUnit(item.unit, 'LTR');
        const baseQty = prod
          ? convertToBaseQty(item.quantity, item.unit || baseUnit, prod)
          : Number(item.quantity) || 0;

        const pEntry = topProductMap.get(prodName) || {
          name: prodName,
          totalAmount: 0,
          totalQty: 0,
          totalUnitCount: 0,
          packUnit: '',
          unit: baseUnit,
          billCount: 0,
        };
        pEntry.totalAmount = round2(pEntry.totalAmount + (Number(item.amount) || 0));
        pEntry.totalQty = round2(pEntry.totalQty + baseQty);
        if (Number(item.unitCount) > 0) {
          pEntry.totalUnitCount = round2(pEntry.totalUnitCount + Number(item.unitCount));
          if (!pEntry.packUnit && item.packUnit) {
            pEntry.packUnit = normalizeUnit(item.packUnit, '');
          }
        }
        pEntry.billCount += 1;
        topProductMap.set(prodName, pEntry);
      }
    }

    const totalGst = round2(totalCgst + totalSgst + totalIgst);

    // 3. Purchases Summary & Eligible Input GST
    let totalPurchases = 0;
    let purchasesExclGst = 0;
    let inputGst = 0;
    let eligibleInputGst = 0;
    let eligibleInputCgst = 0;
    let eligibleInputSgst = 0;
    let eligibleInputIgst = 0;
    let supplierDue = 0;
    let unpaidPurchasesCount = 0;
    let filteredPurchaseCount = 0;

    for (const p of fyPurchases) {
      const tax = Number(p.taxableAmount) || 0;
      const pYmd = normalizeYmd(p.purchaseDate);
      const parts = getYmdParts(pYmd);
      if (parts) {
        const mEntry = monthMap.get(parts.month);
        if (mEntry) {
          mEntry.purchases = round2(mEntry.purchases + tax);
        }
      }

      if (!matchesMonth(pYmd)) continue;

      filteredPurchaseCount += 1;
      const tot = Number(p.totalAmount) || 0;
      const pCgst = Number(p.cgstAmount) || 0;
      const pSgst = Number(p.sgstAmount) || 0;
      const pIgst = Number(p.igstAmount) || 0;
      const gst = pCgst + pSgst + pIgst;
      const due = round2(Math.max(0, tot - (Number(p.paidAmount) || 0)));

      totalPurchases = round2(totalPurchases + tot);
      purchasesExclGst = round2(purchasesExclGst + tax);
      inputGst = round2(inputGst + gst);
      if (p.itcEligible !== false) {
        eligibleInputCgst = round2(eligibleInputCgst + pCgst);
        eligibleInputSgst = round2(eligibleInputSgst + pSgst);
        eligibleInputIgst = round2(eligibleInputIgst + pIgst);
        eligibleInputGst = round2(eligibleInputGst + gst);
      }
      if (due > 0.005) {
        supplierDue = round2(supplierDue + due);
        unpaidPurchasesCount += 1;
      }
    }

    // 4. Expenses Summary
    let totalExpenses = 0;
    let expensesToday = 0;
    let expensesTodayCount = 0;
    let filteredExpenseCount = 0;
    const expensesByCategory = { freight: 0, hammali: 0, salary: 0, rent: 0, other: 0 };

    for (const ex of fyExpenses) {
      const amt = Number(ex.amount) || 0;
      const eYmd = normalizeYmd(ex.expenseDate);
      const parts = getYmdParts(eYmd);
      if (parts) {
        const mEntry = monthMap.get(parts.month);
        if (mEntry) {
          mEntry.expenses = round2(mEntry.expenses + amt);
        }
      }
      if (eYmd === today) {
        expensesToday = round2(expensesToday + amt);
        expensesTodayCount += 1;
      }

      if (!matchesMonth(eYmd)) continue;

      filteredExpenseCount += 1;
      totalExpenses = round2(totalExpenses + amt);
      const cat = expensesByCategory[ex.category] !== undefined ? ex.category : 'other';
      expensesByCategory[cat] = round2(expensesByCategory[cat] + amt);
    }

    // 5. Receipts Today
    let receivedToday = 0;
    let receiptsTodayCount = 0;
    for (const pay of fyPayments) {
      if (pay.type === 'receipt' && normalizeYmd(pay.paymentDate) === today) {
        receivedToday = round2(receivedToday + (Number(pay.amount) || 0));
        receiptsTodayCount += 1;
      }
    }

    // 6. All-time Cash & Bank Book balances
    let cashBalance = 0;
    let bankBalance = 0;
    for (const pay of allPaymentsCashBank) {
      const amt = Number(pay.amount) || 0;
      const sign = pay.type === 'receipt' ? 1 : -1;
      if (pay.mode === 'Cash') cashBalance = round2(cashBalance + sign * amt);
      else bankBalance = round2(bankBalance + sign * amt);
    }
    for (const ex of allExpensesCashBank) {
      const amt = Number(ex.amount) || 0;
      if (ex.paymentMode === 'Cash') cashBalance = round2(cashBalance - amt);
      else bankBalance = round2(bankBalance - amt);
    }

    // 7. Stock & P&L + Total GST Payable (match /api/accounts/pnl month-level stock logic)
    let openingStock = stockSummary.openingStockValue || 0;
    let closingStock = stockSummary.closingStockValue || 0;
    if (monthParam) {
      const startYear = Number(String(fy).split('-')[0]);
      const calYear = monthParam >= 4 ? startYear : startYear + 1;
      const lastDay = new Date(Date.UTC(calYear, monthParam, 0)).getUTCDate();
      const monthEndYmd = `${calYear}-${String(monthParam).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

      if (monthParam === 4) {
        openingStock = stockSummary.openingStockValue || 0;
      } else {
        const prevMonth = monthParam === 1 ? 12 : monthParam - 1;
        const prevYear = monthParam === 1 ? calYear - 1 : calYear;
        const prevLastDay = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
        const prevEndYmd = `${prevYear}-${String(prevMonth).padStart(2, '0')}-${String(prevLastDay).padStart(2, '0')}`;
        const prevStock = await computeStockSummary(fy, prevEndYmd);
        openingStock = prevStock.closingStockValue || 0;
      }
      const endStock = await computeStockSummary(fy, monthEndYmd);
      closingStock = endStock.closingStockValue || 0;
    }

    const cogs = round2(openingStock + purchasesExclGst - closingStock);
    const grossProfit = round2(salesExclGst - cogs);
    const netProfit = round2(grossProfit - totalExpenses);
    const totalGstPayable = round2(totalGst - eligibleInputGst);

    const lowThreshold = settingsDoc?.lowStockDefault ?? 50;
    const minByProd = new Map(productsMeta.map((p) => [String(p._id), p.minStockLevel ?? lowThreshold]));
    const lowStockItems = (stockSummary.products || []).filter((pr) => {
      const minLvl = minByProd.get(pr.productId) ?? lowThreshold;
      return pr.closingQty <= minLvl;
    });

    const recentActivity = [
      ...fyPurchases.slice(0, 5).map((p) => ({
        id: `pur_${p._id}`,
        date: p.purchaseDate,
        kind: 'Purchase',
        title: `${p.supplierName} (#${p.billNumber})`,
        subtitle: p.description || p.paymentStatus,
        amount: p.totalAmount,
        tab: 'purchases',
      })),
      ...fyExpenses.slice(0, 5).map((ex) => ({
        id: `exp_${ex._id}`,
        date: ex.expenseDate,
        kind: 'Expense',
        title: `${String(ex.category || 'other').toUpperCase()} — ${ex.description}`,
        subtitle: `Paid via ${ex.paymentMode}`,
        amount: ex.amount,
        tab: 'purchases',
      })),
      ...fyPayments.slice(0, 5).map((pay) => ({
        id: `pay_${pay._id}`,
        date: pay.paymentDate,
        kind: pay.type === 'receipt' ? 'Money In' : 'Paid Supplier',
        title: pay.partyName,
        subtitle: `${pay.mode}${
          pay.invoiceSerial
            ? ` · Bill #${pay.invoiceSerial}`
            : pay.purchaseBillNumber
            ? ` · Pur #${pay.purchaseBillNumber}`
            : ''
        }`,
        amount: pay.amount,
        tab: 'payments',
      })),
    ]
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
      .slice(0, 8);

    const monthlySeries = FY_MONTHS.map(({ month }) => monthMap.get(month));
    const availableFYs = Array.from(
      new Set([currentFY, ...distinctInvoiceFYs, ...distinctPurchaseFYs])
    )
      .sort()
      .reverse();

    const topCustomers = Array.from(topCustomerMap.values())
      .sort((a, b) => b.totalRevenue - a.totalRevenue)
      .slice(0, 5);

    const topProducts = Array.from(topProductMap.values())
      .sort((a, b) => b.totalAmount - a.totalAmount)
      .slice(0, 5);

    return res.json({
      financialYear: fy,
      month: monthParam,
      availableFYs,
      summary: {
        totalSales,
        totalTaxable,
        totalGst,
        totalCgst,
        totalSgst,
        totalIgst,
        invoiceCount: filteredInvoiceCount,
        averageBill: filteredInvoiceCount > 0 ? round2(totalSales / filteredInvoiceCount) : 0,
      },
      gstSummary: {
        outputGst: totalGst,
        outputCgst: totalCgst,
        outputSgst: totalSgst,
        outputIgst: totalIgst,
        eligibleInputGst,
        eligibleInputCgst,
        eligibleInputSgst,
        eligibleInputIgst,
        totalGstPayable,
      },
      ageing,
      purchasesSummary: {
        totalPurchases,
        purchasesExclGst,
        inputGst,
        eligibleInputGst,
        supplierDue,
        unpaidPurchasesCount,
        purchaseCount: filteredPurchaseCount,
      },
      expensesSummary: {
        totalExpenses,
        byCategory: expensesByCategory,
        expenseCount: filteredExpenseCount,
      },
      stockSummary: {
        openingStockValue: openingStock,
        autoClosingStockValue: stockSummary.autoClosingStockValue || 0,
        closingStockValue: closingStock,
        useAutoClosingStock: stockSummary.useAutoClosingStock,
        totalProducts: (stockSummary.products || []).length,
        lowStockCount: lowStockItems.length,
        lowStockItems: lowStockItems.slice(0, 6),
        products: (stockSummary.products || []).slice(0, 8),
      },
      profitSummary: {
        salesExclGst,
        openingStock,
        purchasesExclGst,
        closingStock,
        cogs,
        grossProfit,
        totalExpenses,
        netProfit,
        outputGst: totalGst,
        inputGst: eligibleInputGst,
        eligibleInputGst,
        totalGstPayable,
        netGstPayable: totalGstPayable,
      },
      cashBankSummary: {
        cashBalance,
        bankBalance,
      },
      todayActivity: {
        salesToday,
        salesTodayCount,
        receivedToday,
        receiptsTodayCount,
        expensesToday,
        expensesTodayCount,
      },
      monthlySeries,
      topCustomers,
      topProducts,
      recentBills,
      recentActivity,
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to load dashboard', error: error.message });
  }
});

export default router;
