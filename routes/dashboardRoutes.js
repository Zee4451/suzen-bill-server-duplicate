import express from 'express';
import Invoice from '../models/Invoice.js';
import Purchase from '../models/Purchase.js';
import Expense from '../models/Expense.js';
import Payment from '../models/Payment.js';
import Product from '../models/Product.js';
import Settings from '../models/Settings.js';
import { protect, requireOwner } from '../middleware/auth.js';
import { getIndianFinancialYear, getFinancialYearBounds } from '../utils/financialYear.js';
import {
  computeDueDate,
  computeStockSummary,
  resolvePaymentStatus,
  round2,
  startOfDayUTC,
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

// GET /api/dashboard?fy=2026-27
router.get('/', protect, requireOwner, async (req, res) => {
  try {
    const currentFY = getIndianFinancialYear(new Date());
    const fy = String(req.query.fy || currentFY).trim();
    const { startDate, endDate } = getFinancialYearBounds(fy);

    const now = new Date();
    const todayStart = startOfDayUTC(now);
    const todayEnd = new Date(todayStart.getTime() + 86400000 - 1);

    const activeInvoiceMatch = {
      isDeleted: false,
      isCancelled: { $ne: true },
      financialYear: fy,
    };

    const [
      fyInvoices,
      fyPurchases,
      fyExpenses,
      fyPayments,
      allPaymentsCashBank,
      allExpensesCashBank,
      topCustomersAgg,
      topProductsAgg,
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
        invoiceDate: { $gte: startDate, $lte: endDate },
      })
        .select('serialNumber customer invoiceDate dueDate grandTotal taxableValue totalBeforeTax hammaliFreight cgstAmount sgstAmount igstAmount paidAmount financialYear')
        .lean(),
      Purchase.find({
        isDeleted: false,
        isCancelled: { $ne: true },
        purchaseDate: { $gte: startDate, $lte: endDate },
      })
        .select('billNumber supplierName purchaseDate description taxableAmount cgstAmount sgstAmount igstAmount totalAmount paidAmount balanceDue paymentStatus')
        .sort({ purchaseDate: -1 })
        .lean(),
      Expense.find({
        isDeleted: false,
        expenseDate: { $gte: startDate, $lte: endDate },
      })
        .select('expenseDate category description paidTo amount paymentMode')
        .sort({ expenseDate: -1 })
        .lean(),
      Payment.find({
        isDeleted: false,
        paymentDate: { $gte: startDate, $lte: endDate },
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
      Invoice.aggregate([
        { $match: activeInvoiceMatch },
        {
          $group: {
            _id: '$customer.name',
            totalRevenue: { $sum: '$grandTotal' },
            billCount: { $sum: 1 },
            gstin: { $first: '$customer.gstin' },
          },
        },
        { $sort: { totalRevenue: -1 } },
        { $limit: 5 },
      ]),
      Invoice.aggregate([
        { $match: activeInvoiceMatch },
        { $unwind: '$items' },
        {
          $group: {
            _id: '$items.name',
            totalAmount: { $sum: '$items.amount' },
            totalQty: { $sum: '$items.quantity' },
            unit: { $first: '$items.unit' },
            billCount: { $sum: 1 },
          },
        },
        { $sort: { totalAmount: -1 } },
        { $limit: 5 },
      ]),
      Invoice.find({ isDeleted: false, isCancelled: { $ne: true } })
        .select('serialNumber purchaseOrderNumber vehicleNumber customer invoiceDate grandTotal paidAmount balanceDue paymentStatus financialYear')
        .sort({ financialYear: -1, serialNumeric: -1, invoiceDate: -1, createdAt: -1 })
        .limit(6)
        .lean(),
      Invoice.distinct('financialYear', { isDeleted: false, isCancelled: { $ne: true } }),
      Purchase.distinct('financialYear', { isDeleted: false, isCancelled: { $ne: true } }),
      computeStockSummary(fy),
      Product.find().select('minStockLevel').lean(),
      Settings.findOne({ key: 'company_settings' }).select('lowStockDefault').lean(),
    ]);

    // 1. Sales, GST, Receivables Ageing & Monthly Series
    let totalSales = 0;
    let totalTaxable = 0;
    let totalCgst = 0;
    let totalSgst = 0;
    let totalIgst = 0;
    let salesExclGst = 0;
    let salesToday = 0;
    let salesTodayCount = 0;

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

    const monthMap = new Map(
      FY_MONTHS.map((m) => [
        m.month,
        { month: m.month, label: m.label, sales: 0, gst: 0, purchases: 0, expenses: 0, count: 0 },
      ])
    );

    const todayUTC = startOfDayUTC(now);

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

      totalSales = round2(totalSales + grand);
      totalTaxable = round2(totalTaxable + taxable);
      totalCgst = round2(totalCgst + cgst);
      totalSgst = round2(totalSgst + sgst);
      totalIgst = round2(totalIgst + igst);
      salesExclGst = round2(salesExclGst + excl);

      const d = new Date(inv.invoiceDate);
      if (d >= todayStart && d <= todayEnd) {
        salesToday = round2(salesToday + grand);
        salesTodayCount += 1;
      }

      const mEntry = monthMap.get(d.getUTCMonth() + 1);
      if (mEntry) {
        mEntry.sales = round2(mEntry.sales + grand);
        mEntry.gst = round2(mEntry.gst + invGst);
        mEntry.count += 1;
      }

      const dueDate = inv.dueDate || computeDueDate(inv.invoiceDate, 30);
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
        const invUTC = startOfDayUTC(d);
        const days = Math.max(0, Math.floor((todayUTC - invUTC) / 86400000));
        if (days <= 30) ageing.bucket0_30 = round2(ageing.bucket0_30 + statusInfo.balanceDue);
        else if (days <= 60) ageing.bucket31_60 = round2(ageing.bucket31_60 + statusInfo.balanceDue);
        else if (days <= 90) ageing.bucket61_90 = round2(ageing.bucket61_90 + statusInfo.balanceDue);
        else ageing.bucket90Plus = round2(ageing.bucket90Plus + statusInfo.balanceDue);
      }
    }

    const totalGst = round2(totalCgst + totalSgst + totalIgst);

    // 2. Purchases Summary
    let totalPurchases = 0;
    let purchasesExclGst = 0;
    let inputGst = 0;
    let supplierDue = 0;
    let unpaidPurchasesCount = 0;

    for (const p of fyPurchases) {
      const tot = Number(p.totalAmount) || 0;
      const tax = Number(p.taxableAmount) || 0;
      const gst = (Number(p.cgstAmount) || 0) + (Number(p.sgstAmount) || 0) + (Number(p.igstAmount) || 0);
      const due = round2(Math.max(0, tot - (Number(p.paidAmount) || 0)));

      totalPurchases = round2(totalPurchases + tot);
      purchasesExclGst = round2(purchasesExclGst + tax);
      inputGst = round2(inputGst + gst);
      if (due > 0.005) {
        supplierDue = round2(supplierDue + due);
        unpaidPurchasesCount += 1;
      }

      const d = new Date(p.purchaseDate);
      const mEntry = monthMap.get(d.getUTCMonth() + 1);
      if (mEntry) {
        mEntry.purchases = round2(mEntry.purchases + tax);
      }
    }

    // 3. Expenses Summary
    let totalExpenses = 0;
    let expensesToday = 0;
    let expensesTodayCount = 0;
    const expensesByCategory = { freight: 0, hammali: 0, salary: 0, rent: 0, other: 0 };

    for (const ex of fyExpenses) {
      const amt = Number(ex.amount) || 0;
      totalExpenses = round2(totalExpenses + amt);
      const cat = expensesByCategory[ex.category] !== undefined ? ex.category : 'other';
      expensesByCategory[cat] = round2(expensesByCategory[cat] + amt);

      const d = new Date(ex.expenseDate);
      if (d >= todayStart && d <= todayEnd) {
        expensesToday = round2(expensesToday + amt);
        expensesTodayCount += 1;
      }
      const mEntry = monthMap.get(d.getUTCMonth() + 1);
      if (mEntry) {
        mEntry.expenses = round2(mEntry.expenses + amt);
      }
    }

    // 4. Receipts Today & Advances
    let receivedToday = 0;
    let receiptsTodayCount = 0;
    for (const pay of fyPayments) {
      if (pay.type === 'receipt') {
        const d = new Date(pay.paymentDate);
        if (d >= todayStart && d <= todayEnd) {
          receivedToday = round2(receivedToday + (Number(pay.amount) || 0));
          receiptsTodayCount += 1;
        }
      }
    }

    // 5. All-time Cash & Bank Book balances (for exact Cash in Hand & Bank Balance)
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

    // 6. Stock & P&L
    const openingStock = stockSummary.openingStockValue || 0;
    const closingStock = stockSummary.closingStockValue || 0;
    const cogs = round2(openingStock + purchasesExclGst - closingStock);
    const grossProfit = round2(salesExclGst - cogs);
    const netProfit = round2(grossProfit - totalExpenses);
    const netGstPayable = round2(totalGst - inputGst);

    const lowThreshold = settingsDoc?.lowStockDefault ?? 50;
    const minByProd = new Map(productsMeta.map((p) => [String(p._id), p.minStockLevel ?? lowThreshold]));
    const lowStockItems = (stockSummary.products || []).filter((pr) => {
      const minLvl = minByProd.get(pr.productId) ?? lowThreshold;
      return pr.closingQty <= minLvl;
    });

    // 7. Recent Combined Accounting Activity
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
      .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0))
      .slice(0, 8);

    const monthlySeries = FY_MONTHS.map(({ month }) => monthMap.get(month));
    const availableFYs = Array.from(
      new Set([currentFY, ...distinctInvoiceFYs, ...distinctPurchaseFYs])
    )
      .sort()
      .reverse();

    return res.json({
      financialYear: fy,
      availableFYs,
      summary: {
        totalSales,
        totalTaxable,
        totalGst,
        totalCgst,
        totalSgst,
        totalIgst,
        invoiceCount: fyInvoices.length,
        averageBill: fyInvoices.length > 0 ? round2(totalSales / fyInvoices.length) : 0,
      },
      ageing,
      purchasesSummary: {
        totalPurchases,
        purchasesExclGst,
        inputGst,
        supplierDue,
        unpaidPurchasesCount,
        purchaseCount: fyPurchases.length,
      },
      expensesSummary: {
        totalExpenses,
        byCategory: expensesByCategory,
        expenseCount: fyExpenses.length,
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
        inputGst,
        netGstPayable,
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
      topCustomers: topCustomersAgg.map((c) => ({
        name: c._id,
        gstin: c.gstin || '',
        totalRevenue: round2(c.totalRevenue),
        billCount: c.billCount,
      })),
      topProducts: topProductsAgg.map((p) => ({
        name: p._id,
        totalAmount: round2(p.totalAmount),
        totalQty: round2(p.totalQty),
        unit: p.unit || 'LTR',
        billCount: p.billCount,
      })),
      recentBills,
      recentActivity,
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to load dashboard', error: error.message });
  }
});

export default router;
