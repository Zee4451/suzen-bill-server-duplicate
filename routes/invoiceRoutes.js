import express from 'express';
import Invoice from '../models/Invoice.js';
import Customer from '../models/Customer.js';
import Product from '../models/Product.js';
import Settings from '../models/Settings.js';
import { protect } from '../middleware/auth.js';
import { getIndianFinancialYear } from '../utils/financialYear.js';
import { amountToIndianWords } from '../utils/amountInWords.js';
import {
  computeDueDate,
  recalculateInvoicePaymentStatus,
  resolvePaymentStatus,
} from '../utils/accountingHelpers.js';
import { diffObjects, logAudit } from '../utils/auditLogger.js';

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
    return {
      productId: item.productId || null,
      name: String(item.name || '').trim(),
      packingNote: String(item.packingNote || '').trim(),
      usageNote: String(item.usageNote || '').trim(),
      hsnCode: String(item.hsnCode || '').trim(),
      quantity,
      unit: String(item.unit || 'LTR').toUpperCase().trim(),
      rate,
      amount,
    };
  });

  const subTotal = round2(items.reduce((sum, item) => sum + item.amount, 0));
  const hammaliFreight = round2(Math.max(0, Number(payload.hammaliFreight) || 0));
  const taxableValue = round2(subTotal + hammaliFreight);

  const taxType = payload.taxType === 'IGST' ? 'IGST' : 'CGST_SGST';
  const cgstRate = taxType === 'CGST_SGST' ? Math.max(0, Number(payload.cgstRate) || 0) : 0;
  const sgstRate = taxType === 'CGST_SGST' ? Math.max(0, Number(payload.sgstRate) || 0) : 0;
  const igstRate = taxType === 'IGST' ? Math.max(0, Number(payload.igstRate) || 0) : 0;

  const cgstAmount = taxType === 'CGST_SGST' ? round2((taxableValue * cgstRate) / 100) : 0;
  const sgstAmount = taxType === 'CGST_SGST' ? round2((taxableValue * sgstRate) / 100) : 0;
  const igstAmount = taxType === 'IGST' ? round2((taxableValue * igstRate) / 100) : 0;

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

async function syncMasterRecords(invoice) {
  // Upsert customer and link lastBillId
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
      customer.address = invoice.customer.address || customer.address;
      customer.gstin = invoice.customer.gstin || customer.gstin;
      customer.state = invoice.customer.state || customer.state;
      customer.stateCode = invoice.customer.stateCode || customer.stateCode;
      customer.placeOfSupply = invoice.customer.placeOfSupply || customer.placeOfSupply;
      customer.lastBillId = invoice._id;
      await customer.save();
    } else {
      customer = await Customer.create({
        name: invoice.customer.name,
        address: invoice.customer.address || '',
        gstin: invoice.customer.gstin || '',
        state: invoice.customer.state || '',
        stateCode: invoice.customer.stateCode || '',
        placeOfSupply: invoice.customer.placeOfSupply || '',
        lastBillId: invoice._id,
      });
    }

    if (!invoice.customerId || String(invoice.customerId) !== String(customer._id)) {
      invoice.customerId = customer._id;
      await invoice.save();
    }
  }

  // Upsert products and link productId onto invoice items for stock tracking
  let itemsChanged = false;
  for (const item of invoice.items) {
    if (!item.name) continue;
    let existing = await Product.findOne({
      name: new RegExp(`^${escapeRegex(item.name)}$`, 'i'),
    });
    if (existing) {
      existing.packingNote = item.packingNote || existing.packingNote;
      existing.usageNote = item.usageNote || existing.usageNote;
      existing.hsnCode = item.hsnCode || existing.hsnCode;
      existing.unit = item.unit || existing.unit;
      existing.defaultRate = item.rate || existing.defaultRate;
      await existing.save();
    } else {
      existing = await Product.create({
        name: item.name,
        packingNote: item.packingNote || '',
        usageNote: item.usageNote || '',
        hsnCode: item.hsnCode || '',
        unit: item.unit || 'LTR',
        defaultRate: item.rate || 0,
      });
    }
    if (!item.productId || String(item.productId) !== String(existing._id)) {
      item.productId = existing._id;
      itemsChanged = true;
    }
  }
  if (itemsChanged) {
    await invoice.save();
  }
}

// GET /api/invoices/next-serial?date=YYYY-MM-DD
router.get('/next-serial', protect, async (req, res) => {
  try {
    const date = req.query.date ? new Date(req.query.date) : new Date();
    const financialYear = getIndianFinancialYear(date);

    const settings = await Settings.findOne({ key: 'company_settings' });
    const startingSerial = settings?.startingSerialNumber || 1;

    const latestNumeric = await Invoice.findOne({
      financialYear,
      serialNumeric: { $ne: null },
    })
      .sort({ serialNumeric: -1 })
      .select('serialNumeric');

    const nextNumber = latestNumeric?.serialNumeric
      ? Math.max(latestNumeric.serialNumeric + 1, startingSerial)
      : startingSerial;

    return res.json({
      serialNumber: String(nextNumber),
      financialYear,
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to generate next serial', error: error.message });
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

function parseFlexibleDate(val) {
  if (!val) return new Date();
  if (val instanceof Date && !Number.isNaN(val.getTime())) return val;
  const s = String(val).trim();
  // Match DD/MM/YY or DD/MM/YYYY or DD-MM-YYYY
  const m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/.exec(s);
  if (m) {
    const day = Number(m[1]);
    const month = Number(m[2]) - 1;
    let year = Number(m[3]);
    if (year < 100) year += 2000;
    const d = new Date(Date.UTC(year, month, day));
    if (!Number.isNaN(d.getTime())) return d;
  }
  const parsed = new Date(s);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

// POST /api/invoices/import
router.post('/import', protect, async (req, res) => {
  try {
    const rawBills = Array.isArray(req.body?.bills) ? req.body.bills : [];
    const duplicateMode =
      req.body?.duplicateMode === 'overwrite'
        ? 'overwrite'
        : req.body?.duplicateMode === 'allow'
          ? 'allow'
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

      const invoiceDate = parseFlexibleDate(b.invoiceDate);
      const financialYear = String(b.financialYear || '').trim() || getIndianFinancialYear(invoiceDate);
      const numericVal = /^\d+$/.test(serialNumber) ? Number(serialNumber) : null;

      // Infer GST % rates from raw amounts when imported file didn't specify percentages
      const payloadForCalc = { ...b, items: rawItems };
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
      const dueDate = b.dueDate ? parseFlexibleDate(b.dueDate) : computeDueDate(invoiceDate, 30);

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
        name: customerName,
        address: String(b.customer?.address || b.customerAddress || '').trim(),
        gstin: String(b.customer?.gstin || b.customerGstin || '').toUpperCase().trim(),
        state: String(b.customer?.state || b.state || '').trim(),
        stateCode: String(b.customer?.stateCode || b.stateCode || '').trim(),
        placeOfSupply: String(b.customer?.placeOfSupply || b.placeOfSupply || '').trim(),
      };

      const existing =
        duplicateMode === 'allow'
          ? null
          : await Invoice.findOne({
              financialYear,
              serialNumber,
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
        existing.customer = customerObj;
        Object.assign(existing, calculated);
        if (initialPaid > 0) {
          existing.paidAmount = payInfo.paidAmount;
        }
        existing.balanceDue = payInfo.balanceDue;
        existing.paymentStatus = payInfo.paymentStatus;
        await existing.save();
        await syncMasterRecords(existing);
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
        paidAmount: payInfo.paidAmount,
        balanceDue: payInfo.balanceDue,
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

    if (from || to) {
      filter.invoiceDate = {};
      if (from) {
        filter.invoiceDate.$gte = new Date(`${from}T00:00:00.000Z`);
      }
      if (to) {
        filter.invoiceDate.$lte = new Date(`${to}T23:59:59.999Z`);
      }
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
    return res.json(invoice);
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

    const invoiceDate = req.body.invoiceDate ? new Date(req.body.invoiceDate) : new Date();
    const financialYear = getIndianFinancialYear(invoiceDate);

    const allowDuplicate = Boolean(req.body.allowDuplicate);

    // Check duplicate serial number within the same financial year
    const duplicate = await Invoice.findOne({
      financialYear,
      serialNumber,
      isDeleted: false,
    });
    if (duplicate && !allowDuplicate) {
      return res.status(409).json({
        duplicateSerial: true,
        serialNumber,
        financialYear,
        message: `Serial number "${serialNumber}" already exists in Financial Year ${financialYear}.`,
      });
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
      ? new Date(req.body.dueDate)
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
        name: customerName,
        address: String(req.body.customer?.address || '').trim(),
        gstin: String(req.body.customer?.gstin || '').toUpperCase().trim(),
        state: String(req.body.customer?.state || '').trim(),
        stateCode: String(req.body.customer?.stateCode || '').trim(),
        placeOfSupply: String(req.body.customer?.placeOfSupply || '').trim(),
      },
      ...calculated,
    });

    await syncMasterRecords(invoice);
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
    if (error.code === 11000) {
      return res.status(409).json({
        message: 'Duplicate serial number within this financial year is not allowed',
      });
    }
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

    const invoiceDate = req.body.invoiceDate ? new Date(req.body.invoiceDate) : existing.invoiceDate;
    const financialYear = getIndianFinancialYear(invoiceDate);

    const allowDuplicate = Boolean(req.body.allowDuplicate);

    const duplicate = await Invoice.findOne({
      _id: { $ne: existing._id },
      financialYear,
      serialNumber,
      isDeleted: false,
    });
    if (duplicate && !allowDuplicate) {
      return res.status(409).json({
        duplicateSerial: true,
        serialNumber,
        financialYear,
        message: `Serial number "${serialNumber}" already exists in Financial Year ${financialYear}.`,
      });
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
    if (req.body.dueDate) {
      existing.dueDate = new Date(req.body.dueDate);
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
      name: customerName,
      address: String(req.body.customer?.address || '').trim(),
      gstin: String(req.body.customer?.gstin || '').toUpperCase().trim(),
      state: String(req.body.customer?.state || '').trim(),
      stateCode: String(req.body.customer?.stateCode || '').trim(),
      placeOfSupply: String(req.body.customer?.placeOfSupply || '').trim(),
    };
    Object.assign(existing, calculated);

    await existing.save();
    await syncMasterRecords(existing);
    const updatedInvoice = await recalculateInvoicePaymentStatus(existing._id);

    const changes = diffObjects(
      beforeSnapshot,
      {
        serialNumber: existing.serialNumber,
        invoiceDate: existing.invoiceDate,
        dueDate: existing.dueDate,
        purchaseOrderNumber: existing.purchaseOrderNumber || '',
        vehicleNumber: existing.vehicleNumber || '',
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
    if (error.code === 11000) {
      return res.status(409).json({
        message: 'Duplicate serial number within this financial year is not allowed',
      });
    }
    return res.status(400).json({ message: 'Failed to update invoice', error: error.message });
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

    const conflict = await Invoice.findOne({
      _id: { $ne: invoice._id },
      financialYear: invoice.financialYear,
      serialNumber: invoice.serialNumber,
      isDeleted: false,
    });
    if (conflict) {
      return res.status(409).json({
        message: `Cannot restore: serial number "${invoice.serialNumber}" is already in use for FY ${invoice.financialYear}`,
      });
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
