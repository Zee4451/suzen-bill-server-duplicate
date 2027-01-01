import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeSerialNumbers, parseSerialInteger } from '../utils/serialAudit.js';
import { buildHsnSummary, computeGstBreakdown, hasPerItemGstRates } from '../utils/gstHelpers.js';
import { executeSafeRestore, validateBackupCollections } from '../utils/backupRestore.js';
import { getJwtSecret, getRateKey } from '../middleware/auth.js';

test('parseSerialInteger accepts positive numeric serials only', () => {
  assert.equal(parseSerialInteger('101'), 101);
  assert.equal(parseSerialInteger(' 0042 '), 42);
  assert.equal(parseSerialInteger('INV-101'), null);
  assert.equal(parseSerialInteger('0'), null);
  assert.equal(parseSerialInteger(''), null);
});

test('analyzeSerialNumbers detects duplicates, cancelled bills, and sequence gaps', () => {
  const report = analyzeSerialNumbers([
    { _id: '1', serialNumber: '10', invoiceDate: '2026-04-01', customer: { name: 'A' }, grandTotal: 100 },
    { _id: '2', serialNumber: '11', invoiceDate: '2026-04-02', customer: { name: 'B' }, grandTotal: 200, isCancelled: true },
    { _id: '3', serialNumber: '13', invoiceDate: '2026-04-03', customer: { name: 'C' }, grandTotal: 300 },
    { _id: '4', serialNumber: '13', invoiceDate: '2026-04-04', customer: { name: 'D' }, grandTotal: 400 },
    { _id: '5', serialNumber: '14', invoiceDate: '2026-04-05', customer: { name: 'E' }, grandTotal: 500, isDeleted: true },
  ]);

  assert.equal(report.activeCount, 3);
  assert.equal(report.cancelledCount, 1);
  assert.equal(report.deletedCount, 1);
  assert.equal(report.duplicateCount, 1);
  assert.equal(report.duplicates[0].serialNumber, '13');
  assert.deepEqual(report.gaps, ['12']);
  assert.equal(report.nextSuggestedSerial, '14');
});

test('computeGstBreakdown preserves uniform invoice GST when no per-item gstRate is set', () => {
  const items = [
    { hsnCode: '2942', unit: 'LTR', quantity: 10, amount: 1000 },
    { hsnCode: '2905', unit: 'KG', quantity: 5, amount: 500 },
  ];
  assert.equal(hasPerItemGstRates(items), false);
  const res = computeGstBreakdown({
    items,
    subTotal: 1500,
    hammaliFreight: 100,
    taxType: 'CGST_SGST',
    cgstRate: 9,
    sgstRate: 9,
    igstRate: 0,
  });
  assert.equal(res.taxableValue, 1600);
  assert.equal(res.cgstAmount, 144);
  assert.equal(res.sgstAmount, 144);
  assert.equal(res.igstAmount, 0);
  assert.equal(res.hsnSummary.length, 2);
});

test('computeGstBreakdown supports mixed per-item GST rates accurately', () => {
  const items = [
    { hsnCode: '2942', unit: 'LTR', quantity: 10, amount: 1000, gstRate: 18 },
    { hsnCode: '3402', unit: 'KG', quantity: 5, amount: 1000, gstRate: 5 },
  ];
  assert.equal(hasPerItemGstRates(items), true);
  const res = computeGstBreakdown({
    items,
    subTotal: 2000,
    hammaliFreight: 0,
    taxType: 'CGST_SGST',
    cgstRate: 9,
    sgstRate: 9,
    igstRate: 0,
  });
  assert.equal(res.cgstAmount, 115); // 90 + 25
  assert.equal(res.sgstAmount, 115);
  assert.equal(res.igstAmount, 0);

  const igstRes = buildHsnSummary({
    items,
    hammaliFreight: 0,
    taxType: 'IGST',
    igstRate: 18,
  });
  assert.equal(igstRes[0].igstAmount, 180);
  assert.equal(igstRes[1].igstAmount, 50);
});

test('validateBackupCollections rejects malformed payloads before destructive writes', () => {
  assert.throws(() => validateBackupCollections(null), /invalid/i);
  assert.throws(() => validateBackupCollections({}), /collections/i);
  assert.throws(() => validateBackupCollections({ collections: {} }), /invoices/i);
  assert.throws(
    () => validateBackupCollections({ collections: { invoices: ['not-an-object'] } }),
    /index 0/i
  );

  const valid = validateBackupCollections({
    collections: { invoices: [{ serialNumber: '1' }], customers: [] },
  });
  assert.equal(valid.invoices.length, 1);
});

test('executeSafeRestore rolls back previous data if an insert fails mid-restore', async () => {
  function createMockModel(initialDocs, failInsertOnCall = false) {
    let docs = initialDocs.map((d) => ({ ...d }));
    return {
      getDocs: () => docs,
      find: () => ({ lean: async () => docs.map((d) => ({ ...d })) }),
      deleteMany: async () => {
        docs = [];
      },
      insertMany: async (nextDocs) => {
        if (failInsertOnCall && nextDocs.some((d) => d.poison)) {
          throw new Error('simulated duplicate key error');
        }
        docs = nextDocs.map((d) => ({ ...d }));
      },
    };
  }

  const invoicesModel = createMockModel([{ _id: 'orig-inv-1' }]);
  const customersModel = createMockModel([{ _id: 'orig-cust-1' }], true);

  await assert.rejects(
    () =>
      executeSafeRestore([
        { name: 'invoices', Model: invoicesModel, docs: [{ _id: 'new-inv-1' }] },
        { name: 'customers', Model: customersModel, docs: [{ _id: 'bad', poison: true }] },
      ]),
    /rolled back safely/i
  );

  assert.deepEqual(invoicesModel.getDocs(), [{ _id: 'orig-inv-1' }]);
  assert.deepEqual(customersModel.getDocs(), [{ _id: 'orig-cust-1' }]);
});

test('getRateKey scopes login lockouts by IP and normalized email', () => {
  const k1 = getRateKey({ ip: '1.2.3.4', body: { email: 'Alice@Example.com' } }, 'login');
  const k2 = getRateKey({ ip: '1.2.3.4', body: { email: 'bob@example.com' } }, 'login');
  const k3 = getRateKey({ ip: '1.2.3.4', body: {} }, 'owner');
  assert.notEqual(k1, k2);
  assert.equal(k1, 'login:1.2.3.4:alice@example.com');
  assert.equal(k3, 'owner:1.2.3.4');
});

test('getJwtSecret fails fast in production when JWT_SECRET is missing', () => {
  const prevEnv = process.env.NODE_ENV;
  const prevSecret = process.env.JWT_SECRET;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.JWT_SECRET;
    assert.throws(() => getJwtSecret(), /JWT_SECRET/);
    process.env.JWT_SECRET = 'test-secret-value';
    assert.equal(getJwtSecret(), 'test-secret-value');
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  }
});
