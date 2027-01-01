import express from 'express';
import Invoice from '../models/Invoice.js';
import Customer from '../models/Customer.js';
import Product from '../models/Product.js';
import Payment from '../models/Payment.js';
import Settings from '../models/Settings.js';
import { protect } from '../middleware/auth.js';
import { getIndianFinancialYear } from '../utils/financialYear.js';
import { amountToIndianWords } from '../utils/amountInWords.js';
import { normalizeYmd, todayYmd } from '../utils/dateUtils.js';
import { normalizeUnit } from '../utils/unitHelpers.js';
import {
  computeDueDate,
  recalculateInvoicePaymentStatus,
  resolvePaymentStatus,
} from '../utils/accountingHelpers.js';
import { diffObjects, logAudit } from '../utils/auditLogger.js';
import { computeGstBreakdown } from '../utils/gstHelpers.js';
import { analyzeSerialNumbers } from '../utils/serialAudit.js';

const router = express.Router();

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function computeInvoiceNumbers(payload) {
  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  const items = rawItems.map((item) => {
    const quantity = Math.max(0, Number(item.quantity) || 0);
    const rate = Math.max(0, Number(item.rate) || 0);
    const amount = round2(quantity * rate);
    const rawUnitCount =
      item.unitCount !== null && item.unitCount !== undefined && item.unitCount !== ''
        ? Math.max(0, Number(item.unitCount) || 0)
        : null;
    const unitCount = rawUnitCount && rawUnitCount > 0 ? rawUnitCount : null;
    const packUnit = unitCount ? normalizeUnit(item.packUnit, '') : normalizeUnit(item.packUnit, '');
    const rawGstRate =
      item.gstRate !== null && item.gstRate !== undefined && item.gstRate !== ''
        ? Math.min(100, Math.max(0, Number(item.gstRate)))
        : null;
    const gstRate = Number.isFinite(rawGstRate) ? rawGstRate : null;
    return {
      productId: item.productId || null,
      name: String(item.name || '').trim(),
      packingNote: String(item.packingNote || '').trim(),
      usageNote: String(item.usageNote || '').trim(),
      hsnCode: String(item.hsnCode || '').trim(),
      quantity,
      unit: normalizeUnit(item.unit, 'LTR'),
      unitCount,
      packUnit,
      rate,
      gstRate,
      amount,
    };
  });

  const subTotal = round2(items.reduce((sum, item) => sum + item.amount, 0));
  const hammaliFreight = round2(Math.max(0, Number(payload.hammaliFreight) || 0));
  const taxType = payload.taxType === 'IGST' ? 'IGST' : 'CGST_SGST';

  const {
    taxableValue,
    cgstRate,
    cgstAmount,
    sgstRate,
    sgstAmount,
    igstRate,
    igstAmount,
  } = computeGstBreakdown({
    items,
    subTotal,
    hammaliFreight,
    taxType,
    cgstRate: payload.cgstRate,
    sgstRate: payload.sgstRate,
    igstRate: payload.igstRate,
  });

  const preRoundTotal = round2(taxableValue + cgstAmount + sgstAmount + igstAmount);
  const roundOff = round2(Number(payload.roundOff) || 0);
  const grandTotal = round2(Math.max(0, preRoundTotal + roundOff));
  const amountInWords = amountToIndianWords(grandTotal);

  return {
    items,
    subTotal,
    hammaliFreight,
    taxableValue,
    taxType,
    cgstRate,
    cgstAmount,
    sgstRate,
    sgstAmount,
    igstRate,
    igstAmount,
    roundOff,
    grandTotal,
    amountInWords,
  };
}

async function syncMasterRecords(invoice, approvedCustomerRates = []) {
  // 1. Link products first so productId exists on invoice items
  let itemsChanged = false;
  const productIdByName = new Map();
  for (const item of invoice.items) {
    if (!item.name) continue;
    let existing = item.productId ? await Product.findById(item.productId) : null;
    if (!existing) {
      existing = await Product.findOne({
        name: new RegExp(`^${escapeRegex(item.name)}$`, 'i'),
      });
    }
    if (!existing) {
      existing = await Product.create({
        name: item.name,
        packingNote: item.packingNote || '',
        usageNote: item.usageNote || '',
        hsnCode: item.hsnCode || '',
        unit: normalizeUnit(item.unit, 'LTR'),
        defaultRate: item.rate || 0,
      });
    }
    productIdByName.set(item.name.trim().toLowerCase(), existing._id);
    if (!item.productId || String(item.productId) !== String(existing._id)) {
      item.productId = existing._id;
      itemsChanged = true;
    }
  }
  if (itemsChanged) {
    await invoice.save();
  }

  // 2. Link / create customer WITHOUT overwriting existing customer addresses or saved rates
  if (invoice.customer?.name) {
    let customer = null;
    if (invoice.customerId) {
      customer = await Customer.findById(invoice.customerId);
    }
    if (!customer) {
      customer = await Customer.findOne({
        name: new RegExp(`^${escapeRegex(invoice.customer.name)}$`, 'i'),
      });
    }

    if (customer) {
      // Only seed default address if customer had no address at all
      if (!customer.address && invoice.customer.address) {
        customer.address = invoice.customer.address;
      }
      if (!customer.gstin && invoice.customer.gstin) {
        customer.gstin = invoice.customer.gstin;
      }
      if (!customer.state && invoice.customer.state) {
        customer.state = invoice.customer.state;
      }
      if (!customer.stateCode && invoice.customer.stateCode) {
        customer.stateCode = invoice.customer.stateCode;
      }
      if (!customer.placeOfSupply && invoice.customer.placeOfSupply) {
        customer.placeOfSupply = invoice.customer.placeOfSupply;
      }
      if (!Array.isArray(customer.addresses) || customer.addresses.length === 0) {
        customer.addresses = [
          {
            label: invoice.customer.addressLabel || 'Main Address',
            address: customer.address || invoice.customer.address || '',
            gstin: customer.gstin || invoice.customer.gstin || '',
            state: customer.state || invoice.customer.state || '',
            stateCode: customer.stateCode || invoice.customer.stateCode || '',
            placeOfSupply: customer.placeOfSupply || invoice.customer.placeOfSupply || '',
            isDefault: true,
          },
        ];
      }

      // Apply only explicitly approved customer rate updates
      if (Array.isArray(approvedCustomerRates) && approvedCustomerRates.length > 0) {
        const rates = Array.isArray(customer.customRates) ? [...customer.customRates] : [];
        for (const entry of approvedCustomerRates) {
          const pName = String(entry.productName || entry.name || '').trim();
          const pUnit = normalizeUnit(entry.unit, 'LTR');
          const pRate = Math.max(0, Number(entry.rate) || 0);
          if (!pName) continue;
          const pId = entry.productId || productIdByName.get(pName.toLowerCase()) || null;

          const existingIdx = rates.findIndex(
            (r) =>
              normalizeUnit(r.unit, 'LTR') === pUnit &&
              ((pId && r.productId && String(r.productId) === String(pId)) ||
                String(r.productName || '').trim().toLowerCase() === pName.toLowerCase())
          );
          if (existingIdx >= 0) {
            rates[existingIdx].rate = pRate;
            rates[existingIdx].productId = pId || rates[existingIdx].productId;
            rates[existingIdx].productName = pName;
            rates[existingIdx].updatedAt = new Date();
          } else {
            rates.push({
              productId: pId,
              productName: pName,
              unit: pUnit,
              rate: pRate,
              updatedAt: new Date(),
            });
          }
        }
        customer.customRates = rates;
      }

      customer.lastBillId = invoice._id;
      await customer.save();
    } else {
      const initialRates = Array.isArray(approvedCustomerRates)
        ? approvedCustomerRates
            .filter((r) => String(r.productName || r.name || '').trim())
            .map((r) => {
              const pName = String(r.productName || r.name || '').trim();
              return {
                productId: r.productId || productIdByName.get(pName.toLowerCase()) || null,
                productName: pName,
                unit: normalizeUnit(r.unit, 'LTR'),
                rate: Math.max(0, Number(r.rate) || 0),
                updatedAt: new Date(),
              };
            })
        : [];

      customer = await Customer.create({
        name: invoice.customer.name,
        address: invoice.customer.address || '',
        gstin: invoice.customer.gstin || '',
        state: invoice.customer.state || '',
        stateCode: invoice.customer.stateCode || '',
        placeOfSupply: invoice.customer.placeOfSupply || '',
        addresses: [
          {
            label: invoice.customer.addressLabel || 'Main Address',
            address: invoice.customer.address || '',
            gstin: invoice.customer.gstin || '',
            state: invoice.customer.state || '',
            stateCode: invoice.customer.stateCode || '',
            placeOfSupply: invoice.customer.placeOfSupply || '',
            isDefault: true,
          },
        ],
        customRates: initialRates,
        lastBillId: invoice._id,
      });
    }

    if (!invoice.customerId || String(invoice.customerId) !== String(customer._id)) {
      invoice.customerId = customer._id;
      await invoice.save();
    }
  }
}

async function getNextAvailableSerial(financialYear) {
  const settings = await Settings.findOne({ key: 'company_settings' })
    .select('startingSerialNumber allowDuplicateBills allowRepeatedSerialNumbers')
    .lean();
  const startingSerial = settings?.startingSerialNumber || 1;

  const latestNumeric = await Invoice.findOne({
    financialYear,
    serialNumeric: { $ne: null },
  })
    .sort({ serialNumeric: -1 })
    .select('serialNumeric')
    .lean();

  const nextNumber = latestNumeric?.serialNumeric
    ? Math.max(latestNumeric.serialNumeric + 1, startingSerial)
    : startingSerial;

  return { nextSerial: String(nextNumber), settings };
}

// GET /api/invoices/serial-audit?financialYear=2026-27
router.get('/serial-audit', protect, async (req, res) => {
  try {
    const financialYear = String(
      req.query.financialYear || getIndianFinancialYear(todayYmd())
    ).trim();
    const docs = await Invoice.find({ financialYear })
      .select('serialNumber invoiceDate customer.name grandTotal isCancelled isDeleted')
      .lean();
    const report = analyzeSerialNumbers(docs);
    return res.json({ financialYear, ...report });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Failed to run serial audit' });
  }
});

// GET /api/invoices/next-serial?date=YYYY-MM-DD
router.get('/next-serial', protect, async (req, res) => {
  try {
    const dateYmd = normalizeYmd(req.query.date) || todayYmd();
    const financialYear = getIndianFinancialYear(dateYmd);
    const { nextSerial } = await getNextAvailableSerial(financialYear);

    return res.json({
      serialNumber: nextSerial,
      financialYear,
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to generate next serial', error: error.message });
  }
});

// GET /api/invoices/check-serial?serialNumber=...&date=YYYY-MM-DD&excludeId=...
router.get('/check-serial', protect, async (req, res) => {
  try {
    const cleanSerial = String(req.query.serialNumber || '').trim();
    const invoiceDate = normalizeYmd(req.query.date) || todayYmd();
    const financialYear = getIndianFinancialYear(invoiceDate);
    const excludeId = String(req.query.excludeId || '').trim();
    const { nextSerial, settings } = await getNextAvailableSerial(financialYear);
    const allowRepeatedSerialNumbers = Boolean(settings?.allowRepeatedSerialNumbers);

    if (!cleanSerial) {
      return res.json({
        exists: false,
        financialYear,
        allowRepeatedSerialNumbers,
        suggestedSerial: nextSerial,
        invoice: null,
      });
    }

    const filter = {
      financialYear,
      serialNumber: cleanSerial,
      isDeleted: false,
    };
    if (/^[0-9a-fA-F]{24}$/.test(excludeId)) {
      filter._id = { $ne: excludeId };
    }

    const existing = await Invoice.findOne(filter)
      .sort({ createdAt: -1 })
      .select('_id serialNumber invoiceDate financialYear customer.name')
      .lean();

    if (!existing) {
      return res.json({
        exists: false,
        financialYear,
        allowRepeatedSerialNumbers,
        suggestedSerial: nextSerial,
        invoice: null,
      });
    }

    return res.json({
      exists: true,
      financialYear,
      allowRepeatedSerialNumbers,
      suggestedSerial: nextSerial,
      invoice: {
        _id: existing._id,
        serialNumber: existing.serialNumber,
        customerName: existing.customer?.name || 'Unknown Customer',
        invoiceDate: existing.invoiceDate,
        financialYear: existing.financialYear,
      },
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to check serial number', error: error.message });
  }
});

// POST /api/invoices/batch
router.post('/batch', protect, async (req, res) => {
  try {
    const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
    if (ids.length === 0) {
      return res.json([]);
    }
    const invoices = await Invoice.find({ _id: { $in: ids } }).sort({
      financialYear: 1,
      serialNumeric: 1,
      serialNumber: 1,
      invoiceDate: 1,
    });
    return res.json(invoices);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to load selected bills', error: error.message });
  }
});

// POST /api/invoices/import
router.post('/import', protect, async (req, res) => {
  try {
    const rawBills = Array.isArray(req.body?.bills) ? req.body.bills : [];
    const duplicateMode = ['overwrite', 'create', 'skip'].includes(req.body?.duplicateMode)
      ? req.body.duplicateMode
      : 'skip';

    if (rawBills.length === 0) {
      return res.status(400).json({ message: 'No bills provided to import' });
    }
    if (rawBills.length > 500) {
      return res.status(400).json({ message: 'Maximum 500 bills can be imported at once' });
    }

    let imported = 0;
    let updated = 0;
    let skipped = 0;
    const errors = [];

    for (let idx = 0; idx < rawBills.length; idx += 1) {
      const b = rawBills[idx] || {};
      const serialNumber = String(b.serialNumber || '').trim();
      const customerName = String(b.customer?.name || b.customerName || '').trim();

      if (!serialNumber) {
        errors.push(`Row ${idx + 1}: Missing Invoice Serial No.`);
        continue;
      }
      if (!customerName) {
        errors.push(`Invoice #${serialNumber}: Missing Customer Name`);
        continue;
      }

      const rawItems = Array.isArray(b.items) ? b.items.filter((i) => i && String(i.name || '').trim()) : [];
      if (rawItems.length === 0) {
        errors.push(`Invoice #${serialNumber}: At least one product item is required`);
        continue;
      }

      const invoiceDate = normalizeYmd(b.invoiceDate) || todayYmd();
      const financialYear = String(b.financialYear || '').trim() || getIndianFinancialYear(invoiceDate);
      const numericVal = /^\d+$/.test(serialNumber) ? Number(serialNumber) : null;

      const payloadForCalc = {
        ...b,
        items: rawItems.map((it) => {
          const noteMatch = /^\s*(\d+(?:\.\d+)?)\s+([A-Za-z]+)\s*[x×]/i.exec(
            String(it.packingNote || '')
          );
          const hasUnitCount =
            it.unitCount !== null && it.unitCount !== undefined && Number(it.unitCount) > 0;
          return {
            ...it,
            unitCount: hasUnitCount ? Number(it.unitCount) : noteMatch ? Number(noteMatch[1]) : null,
            packUnit: it.packUnit || (noteMatch ? String(noteMatch[2]).toUpperCase() : ''),
          };
        }),
      };
      const preSub = round2(
        rawItems.reduce(
          (s, i) => s + Math.max(0, Number(i.quantity) || 0) * Math.max(0, Number(i.rate) || 0),
          0
        )
      );
      const preTaxable = round2(preSub + Math.max(0, Number(b.hammaliFreight) || 0));
      if (
        preTaxable > 0 &&
        !Number(b.cgstRate) &&
        !Number(b.sgstRate) &&
        !Number(b.igstRate)
      ) {
        if (Number(b.igstAmount) > 0) {
          payloadForCalc.taxType = 'IGST';
          payloadForCalc.igstRate = round2((Number(b.igstAmount) / preTaxable) * 100);
        } else if (Number(b.cgstAmount) > 0 || Number(b.sgstAmount) > 0) {
          payloadForCalc.taxType = 'CGST_SGST';
          payloadForCalc.cgstRate = round2(((Number(b.cgstAmount) || 0) / preTaxable) * 100);
          payloadForCalc.sgstRate = round2(((Number(b.sgstAmount) || 0) / preTaxable) * 100);
        }
      }

      const calculated = computeInvoiceNumbers(payloadForCalc);
      const dueDate = b.dueDate ? normalizeYmd(b.dueDate) : computeDueDate(invoiceDate, 30);

      let initialPaid = Math.max(0, Number(b.paidAmount) || 0);
      if (String(b.paymentStatus || '').toLowerCase() === 'paid' && initialPaid === 0) {
        initialPaid = calculated.grandTotal;
      }
      initialPaid = Math.min(calculated.grandTotal, round2(initialPaid));
      const payInfo = resolvePaymentStatus({
        totalAmount: calculated.grandTotal,
        paidAmount: initialPaid,
        dueDate,
        isCancelled: false,
      });

      const customerObj = {
        addressLabel: String(b.customer?.addressLabel || '').trim(),
        name: customerName,
        address: String(b.customer?.address || b.customerAddress || '').trim(),
        gstin: String(b.customer?.gstin || b.customerGstin || '').toUpperCase().trim(),
        state: String(b.customer?.state || b.state || '').trim(),
        stateCode: String(b.customer?.stateCode || b.stateCode || '').trim(),
        placeOfSupply: String(b.customer?.placeOfSupply || b.placeOfSupply || '').trim(),
      };

      // Match exact bill identity (FY + serialNumber + invoiceDate + customer name) so distinct
      // bills sharing the same serial number (e.g. #920 baabji paints & #920 KS Enterprises)
      // are imported as separate bills instead of skipping or overwriting each other.
      const existing =
        duplicateMode === 'create'
          ? null
          : await Invoice.findOne({
              financialYear,
              serialNumber,
              invoiceDate,
              'customer.name': new RegExp(`^${escapeRegex(customerName)}$`, 'i'),
              isDeleted: false,
            });

      if (existing) {
        if (duplicateMode === 'skip') {
          skipped += 1;
          continue;
        }
        existing.serialNumeric = numericVal;
        existing.invoiceDate = invoiceDate;
        existing.dueDate = dueDate;
        existing.purchaseOrderNumber = String(b.purchaseOrderNumber || '').trim();
        existing.vehicleNumber = String(b.vehicleNumber || '').toUpperCase().trim();
        if (b.showVehicleNumber !== undefined) {
          existing.showVehicleNumber = Boolean(b.showVehicleNumber);
        }
        if (b.showStampSeal !== undefined) {
          existing.showStampSeal = Boolean(b.showStampSeal);
        }
        existing.customer = customerObj;
        Object.assign(existing, calculated);
        await existing.save();
        await syncMasterRecords(existing);
        await recalculateInvoicePaymentStatus(existing._id);
        updated += 1;
        continue;
      }

      const created = await Invoice.create({
        serialNumber,
        serialNumeric: numericVal,
        financialYear,
        invoiceDate,
        dueDate,
        purchaseOrderNumber: String(b.purchaseOrderNumber || '').trim(),
        vehicleNumber: String(b.vehicleNumber || '').toUpperCase().trim(),
        showVehicleNumber: b.showVehicleNumber !== undefined ? Boolean(b.showVehicleNumber) : true,
        showStampSeal: b.showStampSeal !== undefined ? Boolean(b.showStampSeal) : true,
        paidAmount: 0,
        balanceDue: calculated.grandTotal,
        paymentStatus: payInfo.paymentStatus,
        copyTypes: {
          originalForBuyer: Boolean(b.copyTypes?.originalForBuyer ?? true),
          duplicateForTransporter: Boolean(b.copyTypes?.duplicateForTransporter),
          triplicateOfficeCopy: Boolean(b.copyTypes?.triplicateOfficeCopy),
        },
        customer: customerObj,
        ...calculated,
      });
      await syncMasterRecords(created);

      // Sync a linked Payment receipt when imported bills already have a Paid Amount
      if (payInfo.paidAmount > 0.005) {
        await Payment.create({
          type: 'receipt',
          partyType: 'customer',
          customerId: created.customerId || null,
          invoiceId: created._id,
          invoiceSerial: created.serialNumber,
          partyName: created.customer.name,
          paymentDate: created.invoiceDate,
          financialYear: created.financialYear,
          amount: payInfo.paidAmount,
          mode: ['Cash', 'UPI', 'Bank', 'Cheque'].includes(b.paymentMode)
            ? b.paymentMode
            : 'Cash',
          note: 'Imported with bill',
        });
        await recalculateInvoicePaymentStatus(created._id);
      } else {
        created.balanceDue = payInfo.balanceDue;
        created.paymentStatus = payInfo.paymentStatus;
        await created.save();
      }
      imported += 1;
    }

    await logAudit({
      user: req.user,
      action: 'CREATE',
      entityType: 'Invoice',
      entityId: 'bulk_import',
      entityLabel: `Import (${imported + updated} bills)`,
      summary: `Imported ${imported} new bill(s), updated ${updated}, skipped ${skipped} duplicate(s)`,
    });

    return res.json({
      message: `Import complete: ${imported} added, ${updated} updated, ${skipped} skipped`,
      imported,
      updated,
      skipped,
      errors,
    });
  } catch (error) {
    return res.status(400).json({ message: 'Failed to import bills', error: error.message });
  }
});

// GET /api/invoices
router.get('/', protect, async (req, res) => {
  try {
    const {
      q = '',
      from = '',
      to = '',
      fy = '',
      status = '',
      trash = 'false',
      sort = 'serial_desc',
      page = '1',
      limit = '50',
    } = req.query;

    const filter = {
      isDeleted: trash === 'true',
    };

    if (fy) {
      filter.financialYear = String(fy).trim();
    }

    if (status === 'Cancelled') {
      filter.isCancelled = true;
    } else if (status) {
      filter.isCancelled = { $ne: true };
    }

    const fromYmd = normalizeYmd(from);
    const toYmd = normalizeYmd(to);
    if (fromYmd || toYmd) {
      filter.invoiceDate = {};
      if (fromYmd) filter.invoiceDate.$gte = fromYmd;
      if (toYmd) filter.invoiceDate.$lte = toYmd;
    }

    const search = String(q).trim();
    if (search) {
      filter.$or = [
        { serialNumber: { $regex: escapeRegex(search), $options: 'i' } },
        { purchaseOrderNumber: { $regex: escapeRegex(search), $options: 'i' } },
        { vehicleNumber: { $regex: escapeRegex(search), $options: 'i' } },
        { 'customer.name': { $regex: escapeRegex(search), $options: 'i' } },
        { 'customer.gstin': { $regex: escapeRegex(search), $options: 'i' } },
        { 'customer.placeOfSupply': { $regex: escapeRegex(search), $options: 'i' } },
      ];
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));

    const sortMap = {
      serial_desc: { financialYear: -1, serialNumeric: -1, serialNumber: -1, createdAt: -1 },
      serial_asc: { financialYear: 1, serialNumeric: 1, serialNumber: 1, createdAt: 1 },
      date_desc: { invoiceDate: -1, serialNumeric: -1, createdAt: -1 },
      date_asc: { invoiceDate: 1, serialNumeric: 1, createdAt: 1 },
    };
    const sortSpec = sortMap[sort] || sortMap.serial_desc;

    const [rawInvoices, total, trashCount] = await Promise.all([
      Invoice.find(filter)
        .sort(sortSpec)
        .skip(status && status !== 'Cancelled' ? 0 : (pageNum - 1) * limitNum)
        .limit(status && status !== 'Cancelled' ? 500 : limitNum),
      Invoice.countDocuments(filter),
      Invoice.countDocuments({ isDeleted: true }),
    ]);

    let invoices = rawInvoices.map((inv) => {
      const obj = inv.toObject();
      obj.invoiceDate = normalizeYmd(obj.invoiceDate) || obj.invoiceDate;
      if (obj.dueDate) obj.dueDate = normalizeYmd(obj.dueDate);
      if (obj.showVehicleNumber === undefined) obj.showVehicleNumber = true;
      if (obj.showStampSeal === undefined) obj.showStampSeal = true;
      if (!obj.isCancelled && !obj.isDeleted) {
        const resolved = resolvePaymentStatus({
          totalAmount: obj.grandTotal,
          paidAmount: obj.paidAmount || 0,
          dueDate: obj.dueDate,
          isCancelled: obj.isCancelled,
        });
        obj.paymentStatus = resolved.paymentStatus;
        obj.balanceDue = resolved.balanceDue;
      }
      return obj;
    });

    if (status && status !== 'Cancelled') {
      invoices = invoices.filter((inv) => inv.paymentStatus === status);
    }

    return res.json({
      invoices,
      total: status && status !== 'Cancelled' ? invoices.length : total,
      trashCount,
      page: pageNum,
      pages: Math.ceil((status && status !== 'Cancelled' ? invoices.length : total) / limitNum),
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to fetch invoices', error: error.message });
  }
});

// GET /api/invoices/:id
router.get('/:id', protect, async (req, res) => {
  try {
    const invoice = await Invoice.findById(req.params.id);
    if (!invoice) {
      return res.status(404).json({ message: 'Invoice not found' });
    }
    const obj = invoice.toObject();
    obj.invoiceDate = normalizeYmd(obj.invoiceDate) || obj.invoiceDate;
    if (obj.dueDate) obj.dueDate = normalizeYmd(obj.dueDate);
    if (obj.showVehicleNumber === undefined) obj.showVehicleNumber = true;
    if (obj.showStampSeal === undefined) obj.showStampSeal = true;
    return res.json(obj);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to fetch invoice', error: error.message });
  }
});

// POST /api/invoices
router.post('/', protect, async (req, res) => {
  try {
    const serialNumber = String(req.body.serialNumber || '').trim();
    if (!serialNumber) {
      return res.status(400).json({ message: 'Invoice serial number is required' });
    }

    const customerName = String(req.body.customer?.name || '').trim();
    if (!customerName) {
      return res.status(400).json({ message: 'Customer name is required' });
    }

    const invoiceDate = normalizeYmd(req.body.invoiceDate) || todayYmd();
    const financialYear = getIndianFinancialYear(invoiceDate);
    const { nextSerial, settings } = await getNextAvailableSerial(financialYear);

    // Enforce Duplicate Bill permission if request originates from Duplicate flow
    if (req.body.isDuplicateCopy && !settings?.allowDuplicateBills) {
      return res.status(403).json({
        message: 'Duplicate bills are disabled in Settings.',
        code: 'DUPLICATE_BILLS_DISABLED',
      });
    }

    // Enforce Repeated Serial Number permission on backend
    if (!settings?.allowRepeatedSerialNumbers) {
      const existingSerial = await Invoice.findOne({
        financialYear,
        serialNumber,
        isDeleted: false,
      })
        .select('_id serialNumber customer.name invoiceDate')
        .lean();
      if (existingSerial) {
        return res.status(409).json({
          message: 'This serial number already exists',
          code: 'SERIAL_EXISTS',
          suggestedSerial: nextSerial,
          existing: {
            _id: existingSerial._id,
            serialNumber: existingSerial.serialNumber,
            customerName: existingSerial.customer?.name || 'Unknown Customer',
            invoiceDate: existingSerial.invoiceDate,
          },
        });
      }
    }

    const calculated = computeInvoiceNumbers(req.body);
    if (calculated.items.length === 0 || calculated.items.some((i) => !i.name)) {
      return res.status(400).json({ message: 'Each product row must have a product name' });
    }

    const numericVal = /^\d+$/.test(serialNumber) ? Number(serialNumber) : null;

    let creditDays = 30;
    if (req.body.customerId) {
      const cust = await Customer.findById(req.body.customerId).select('creditDays');
      if (cust && cust.creditDays !== undefined) creditDays = cust.creditDays;
    } else {
      const cust = await Customer.findOne({
        name: new RegExp(`^${escapeRegex(customerName)}$`, 'i'),
      }).select('creditDays');
      if (cust && cust.creditDays !== undefined) creditDays = cust.creditDays;
    }
    const dueDate = req.body.dueDate
      ? normalizeYmd(req.body.dueDate)
      : computeDueDate(invoiceDate, creditDays);
    const initPay = resolvePaymentStatus({
      totalAmount: calculated.grandTotal,
      paidAmount: 0,
      dueDate,
      isCancelled: false,
    });

    const invoice = await Invoice.create({
      serialNumber,
      serialNumeric: numericVal,
      financialYear,
      invoiceDate,
      dueDate,
      purchaseOrderNumber: String(req.body.purchaseOrderNumber || '').trim(),
      vehicleNumber: String(req.body.vehicleNumber || '').toUpperCase().trim(),
      showVehicleNumber:
        req.body.showVehicleNumber !== undefined ? Boolean(req.body.showVehicleNumber) : true,
      showStampSeal:
        req.body.showStampSeal !== undefined ? Boolean(req.body.showStampSeal) : true,
      paidAmount: initPay.paidAmount,
      balanceDue: initPay.balanceDue,
      paymentStatus: initPay.paymentStatus,
      copyTypes: {
        originalForBuyer: Boolean(req.body.copyTypes?.originalForBuyer ?? true),
        duplicateForTransporter: Boolean(req.body.copyTypes?.duplicateForTransporter),
        triplicateOfficeCopy: Boolean(req.body.copyTypes?.triplicateOfficeCopy),
      },
      customerId: req.body.customerId || null,
      customer: {
        addressLabel: String(req.body.customer?.addressLabel || '').trim(),
        name: customerName,
        address: String(req.body.customer?.address || '').trim(),
        gstin: String(req.body.customer?.gstin || '').toUpperCase().trim(),
        state: String(req.body.customer?.state || '').trim(),
        stateCode: String(req.body.customer?.stateCode || '').trim(),
        placeOfSupply: String(req.body.customer?.placeOfSupply || '').trim(),
      },
      ...calculated,
    });

    await syncMasterRecords(invoice, req.body.updateCustomerRates);
    await logAudit({
      user: req.user,
      action: 'CREATE',
      entityType: 'Invoice',
      entityId: invoice._id,
      entityLabel: `Invoice #${invoice.serialNumber}`,
      summary: `Created Tax Invoice #${invoice.serialNumber} for ${customerName} (₹${invoice.grandTotal.toFixed(2)})`,
    });
    return res.status(201).json(invoice);
  } catch (error) {
    return res.status(400).json({ message: 'Failed to create invoice', error: error.message });
  }
});

// PUT /api/invoices/:id
router.put('/:id', protect, async (req, res) => {
  try {
    const existing = await Invoice.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ message: 'Invoice not found' });
    }

    const serialNumber = String(req.body.serialNumber || '').trim();
    if (!serialNumber) {
      return res.status(400).json({ message: 'Invoice serial number is required' });
    }

    const customerName = String(req.body.customer?.name || '').trim();
    if (!customerName) {
      return res.status(400).json({ message: 'Customer name is required' });
    }

    const invoiceDate = req.body.invoiceDate
      ? normalizeYmd(req.body.invoiceDate) || existing.invoiceDate
      : existing.invoiceDate;
    const financialYear = getIndianFinancialYear(invoiceDate);

    // Enforce Repeated Serial Number permission when editing changes serial number or FY
    const serialOrFyChanged =
      serialNumber !== existing.serialNumber || financialYear !== existing.financialYear;
    if (serialOrFyChanged) {
      const { nextSerial, settings } = await getNextAvailableSerial(financialYear);
      if (!settings?.allowRepeatedSerialNumbers) {
        const conflict = await Invoice.findOne({
          _id: { $ne: existing._id },
          financialYear,
          serialNumber,
          isDeleted: false,
        })
          .select('_id serialNumber customer.name invoiceDate')
          .lean();
        if (conflict) {
          return res.status(409).json({
            message: 'This serial number already exists',
            code: 'SERIAL_EXISTS',
            suggestedSerial: nextSerial,
            existing: {
              _id: conflict._id,
              serialNumber: conflict.serialNumber,
              customerName: conflict.customer?.name || 'Unknown Customer',
              invoiceDate: conflict.invoiceDate,
            },
          });
        }
      }
    }

    const calculated = computeInvoiceNumbers(req.body);
    if (calculated.items.length === 0 || calculated.items.some((i) => !i.name)) {
      return res.status(400).json({ message: 'Each product row must have a product name' });
    }

    const beforeSnapshot = {
      serialNumber: existing.serialNumber,
      invoiceDate: existing.invoiceDate,
      dueDate: existing.dueDate,
      purchaseOrderNumber: existing.purchaseOrderNumber || '',
      vehicleNumber: existing.vehicleNumber || '',
      showVehicleNumber: existing.showVehicleNumber !== false,
      showStampSeal: existing.showStampSeal !== false,
      customerName: existing.customer?.name,
      taxableValue: existing.taxableValue,
      grandTotal: existing.grandTotal,
    };

    existing.serialNumber = serialNumber;
    existing.serialNumeric = /^\d+$/.test(serialNumber) ? Number(serialNumber) : null;
    existing.financialYear = financialYear;
    existing.invoiceDate = invoiceDate;
    existing.purchaseOrderNumber = String(req.body.purchaseOrderNumber || '').trim();
    existing.vehicleNumber = String(req.body.vehicleNumber || '').toUpperCase().trim();
    if (req.body.showVehicleNumber !== undefined) {
      existing.showVehicleNumber = Boolean(req.body.showVehicleNumber);
    }
    if (req.body.showStampSeal !== undefined) {
      existing.showStampSeal = Boolean(req.body.showStampSeal);
    }
    if (req.body.dueDate) {
      existing.dueDate = normalizeYmd(req.body.dueDate);
    } else if (!existing.dueDate) {
      existing.dueDate = computeDueDate(invoiceDate, 30);
    }
    existing.copyTypes = {
      originalForBuyer: Boolean(req.body.copyTypes?.originalForBuyer ?? true),
      duplicateForTransporter: Boolean(req.body.copyTypes?.duplicateForTransporter),
      triplicateOfficeCopy: Boolean(req.body.copyTypes?.triplicateOfficeCopy),
    };
    existing.customerId = req.body.customerId || existing.customerId;
    existing.customer = {
      addressLabel: String(req.body.customer?.addressLabel || '').trim(),
      name: customerName,
      address: String(req.body.customer?.address || '').trim(),
      gstin: String(req.body.customer?.gstin || '').toUpperCase().trim(),
      state: String(req.body.customer?.state || '').trim(),
      stateCode: String(req.body.customer?.stateCode || '').trim(),
      placeOfSupply: String(req.body.customer?.placeOfSupply || '').trim(),
    };
    Object.assign(existing, calculated);

    await existing.save();
    await syncMasterRecords(existing, req.body.updateCustomerRates);
    const updatedInvoice = await recalculateInvoicePaymentStatus(existing._id);

    const changes = diffObjects(
      beforeSnapshot,
      {
        serialNumber: existing.serialNumber,
        invoiceDate: existing.invoiceDate,
        dueDate: existing.dueDate,
        purchaseOrderNumber: existing.purchaseOrderNumber || '',
        vehicleNumber: existing.vehicleNumber || '',
        showVehicleNumber: existing.showVehicleNumber !== false,
        showStampSeal: existing.showStampSeal !== false,
        customerName: existing.customer?.name,
        taxableValue: existing.taxableValue,
        grandTotal: existing.grandTotal,
      },
      [
        'serialNumber',
        'invoiceDate',
        'dueDate',
        'purchaseOrderNumber',
        'vehicleNumber',
        'showVehicleNumber',
        'showStampSeal',
        'customerName',
        'taxableValue',
        'grandTotal',
      ]
    );

    await logAudit({
      user: req.user,
      action: 'UPDATE',
      entityType: 'Invoice',
      entityId: existing._id,
      entityLabel: `Invoice #${existing.serialNumber}`,
      summary: `Updated Tax Invoice #${existing.serialNumber} (${existing.customer?.name}, ₹${existing.grandTotal.toFixed(2)})`,
      changes,
    });

    return res.json(updatedInvoice || existing);
  } catch (error) {
    return res.status(400).json({ message: 'Failed to update invoice', error: error.message });
  }
});

// PATCH /api/invoices/:id/vehicle-visibility
router.patch('/:id/vehicle-visibility', protect, async (req, res) => {
  try {
    const invoice = await Invoice.findById(req.params.id);
    if (!invoice) {
      return res.status(404).json({ message: 'Invoice not found' });
    }
    invoice.showVehicleNumber = Boolean(req.body?.showVehicleNumber);
    await invoice.save();
    return res.json(invoice);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to update vehicle visibility', error: error.message });
  }
});

// PATCH /api/invoices/:id/stamp-visibility
router.patch('/:id/stamp-visibility', protect, async (req, res) => {
  try {
    const invoice = await Invoice.findById(req.params.id);
    if (!invoice) {
      return res.status(404).json({ message: 'Invoice not found' });
    }
    invoice.showStampSeal = Boolean(req.body?.showStampSeal);
    await invoice.save();
    return res.json(invoice);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to update stamp seal visibility', error: error.message });
  }
});

// DELETE /api/invoices/:id (soft delete -> Trash, or ?permanent=true)
router.delete('/:id', protect, async (req, res) => {
  try {
    const permanent = req.query.permanent === 'true';
    if (permanent) {
      const deleted = await Invoice.findByIdAndDelete(req.params.id);
      if (!deleted) {
        return res.status(404).json({ message: 'Invoice not found' });
      }
      await logAudit({
        user: req.user,
        action: 'PERMANENT_DELETE',
        entityType: 'Invoice',
        entityId: deleted._id,
        entityLabel: `Invoice #${deleted.serialNumber}`,
        summary: `Permanently deleted Invoice #${deleted.serialNumber} (${deleted.customer?.name})`,
      });
      return res.json({ message: 'Invoice permanently deleted' });
    }

    const invoice = await Invoice.findByIdAndUpdate(
      req.params.id,
      { $set: { isDeleted: true, deletedAt: new Date() } },
      { new: true }
    );
    if (!invoice) {
      return res.status(404).json({ message: 'Invoice not found' });
    }
    await logAudit({
      user: req.user,
      action: 'DELETE',
      entityType: 'Invoice',
      entityId: invoice._id,
      entityLabel: `Invoice #${invoice.serialNumber}`,
      summary: `Moved Invoice #${invoice.serialNumber} (${invoice.customer?.name}) to Trash`,
    });
    return res.json({ message: 'Invoice moved to Trash', invoice });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to delete invoice', error: error.message });
  }
});

// POST /api/invoices/:id/cancel
router.post('/:id/cancel', protect, async (req, res) => {
  try {
    const invoice = await Invoice.findById(req.params.id);
    if (!invoice) {
      return res.status(404).json({ message: 'Invoice not found' });
    }
    const reason = String(req.body?.reason || '').trim() || 'Cancelled by user';
    invoice.isCancelled = true;
    invoice.cancelledAt = new Date();
    invoice.cancelReason = reason;
    invoice.balanceDue = 0;
    await invoice.save();

    await logAudit({
      user: req.user,
      action: 'CANCEL',
      entityType: 'Invoice',
      entityId: invoice._id,
      entityLabel: `Invoice #${invoice.serialNumber}`,
      summary: `Cancelled Invoice #${invoice.serialNumber} (${invoice.customer?.name}) — Reason: ${reason}`,
    });

    return res.json({ message: 'Invoice cancelled', invoice });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to cancel invoice', error: error.message });
  }
});

// POST /api/invoices/:id/uncancel
router.post('/:id/uncancel', protect, async (req, res) => {
  try {
    const invoice = await Invoice.findById(req.params.id);
    if (!invoice) {
      return res.status(404).json({ message: 'Invoice not found' });
    }
    invoice.isCancelled = false;
    invoice.cancelledAt = null;
    invoice.cancelReason = '';
    await invoice.save();
    const updated = await recalculateInvoicePaymentStatus(invoice._id);

    await logAudit({
      user: req.user,
      action: 'RESTORE',
      entityType: 'Invoice',
      entityId: invoice._id,
      entityLabel: `Invoice #${invoice.serialNumber}`,
      summary: `Re-activated cancelled Invoice #${invoice.serialNumber} (${invoice.customer?.name})`,
    });

    return res.json({ message: 'Invoice re-activated', invoice: updated || invoice });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to re-activate invoice', error: error.message });
  }
});

// POST /api/invoices/:id/restore
router.post('/:id/restore', protect, async (req, res) => {
  try {
    const invoice = await Invoice.findById(req.params.id);
    if (!invoice) {
      return res.status(404).json({ message: 'Invoice not found' });
    }

    const { nextSerial, settings } = await getNextAvailableSerial(invoice.financialYear);
    if (!settings?.allowRepeatedSerialNumbers) {
      const conflict = await Invoice.findOne({
        _id: { $ne: invoice._id },
        financialYear: invoice.financialYear,
        serialNumber: invoice.serialNumber,
        isDeleted: false,
      })
        .select('_id serialNumber')
        .lean();
      if (conflict) {
        return res.status(409).json({
          message: 'This serial number already exists',
          code: 'SERIAL_EXISTS',
          suggestedSerial: nextSerial,
        });
      }
    }

    invoice.isDeleted = false;
    invoice.deletedAt = null;
    await invoice.save();
    const updated = await recalculateInvoicePaymentStatus(invoice._id);

    await logAudit({
      user: req.user,
      action: 'RESTORE',
      entityType: 'Invoice',
      entityId: invoice._id,
      entityLabel: `Invoice #${invoice.serialNumber}`,
      summary: `Restored Invoice #${invoice.serialNumber} (${invoice.customer?.name}) from Trash`,
    });

    return res.json({ message: 'Invoice restored', invoice: updated || invoice });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to restore invoice', error: error.message });
  }
});

export default router;
