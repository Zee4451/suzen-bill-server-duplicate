import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDueDate,
  resolvePaymentStatus,
  round2,
} from '../utils/accountingHelpers.js';
import {
  getFinancialYearBounds,
  getFinancialYearYmdBounds,
  getIndianFinancialYear,
} from '../utils/financialYear.js';
import { normalizeYmd, addDaysYmd, diffDaysYmd } from '../utils/dateUtils.js';
import { convertToBaseQty, convertRateForUnit } from '../utils/unitHelpers.js';
import { amountToIndianWords } from '../utils/amountInWords.js';
import {
  decryptBackupPayload,
  encryptBackupPayload,
} from '../utils/backupCrypto.js';

test('resolvePaymentStatus handles Unpaid, Partly Paid, Paid, Overdue, and Cancelled', () => {
  const futureDue = addDaysYmd(new Date(), 10);
  const pastDue = '2020-01-01';

  const unpaid = resolvePaymentStatus({
    totalAmount: 15316.4,
    paidAmount: 0,
    dueDate: futureDue,
  });
  assert.equal(unpaid.paymentStatus, 'Unpaid');
  assert.equal(unpaid.balanceDue, 15316.4);

  const partly = resolvePaymentStatus({
    totalAmount: 15316.4,
    paidAmount: 10000,
    dueDate: futureDue,
  });
  assert.equal(partly.paymentStatus, 'Partly Paid');
  assert.equal(partly.balanceDue, 5316.4);

  const paid = resolvePaymentStatus({
    totalAmount: 15316.4,
    paidAmount: 15316.4,
    dueDate: pastDue,
  });
  assert.equal(paid.paymentStatus, 'Paid');
  assert.equal(paid.balanceDue, 0);

  const overdue = resolvePaymentStatus({
    totalAmount: 15316.4,
    paidAmount: 5000,
    dueDate: pastDue,
  });
  assert.equal(overdue.paymentStatus, 'Overdue');
  assert.equal(overdue.balanceDue, 10316.4);

  const cancelled = resolvePaymentStatus({
    totalAmount: 15316.4,
    paidAmount: 0,
    dueDate: pastDue,
    isCancelled: true,
  });
  assert.equal(cancelled.balanceDue, 0);
});

test('YYYY-MM-DD date utilities avoid UTC shift and computeDueDate adds creditDays accurately', () => {
  assert.equal(normalizeYmd('2026-12-28'), '2026-12-28');
  assert.equal(normalizeYmd('2026-12-28T00:00:00.000Z'), '2026-12-28');
  assert.equal(normalizeYmd('28/12/2026'), '2026-12-28');
  assert.equal(diffDaysYmd('2026-12-28', '2026-12-30'), 2);

  const due = computeDueDate('2026-12-01', 30);
  assert.equal(due, '2026-12-31');

  const dueZero = computeDueDate('2026-12-01', 0);
  assert.equal(dueZero, '2026-12-01');
});

test('Unit conversions accurately convert DRUM/KG/custom units to product base unit', () => {
  const prod = {
    unit: 'LTR',
    unitConversions: [{ unit: 'DRUM', factorToBase: 220 }],
  };
  assert.equal(convertToBaseQty(2, 'DRUM', prod), 440);
  assert.equal(convertToBaseQty(50, 'LTR', prod), 50);
  assert.equal(convertRateForUnit(50, 'DRUM', prod), 11000);
});

test('Indian Financial Year runs April 1 to March 31', () => {
  assert.equal(getIndianFinancialYear('2026-04-01'), '2026-27');
  assert.equal(getIndianFinancialYear('2026-03-31'), '2025-26');
  assert.equal(getIndianFinancialYear('2026-12-26'), '2026-27');

  const bounds = getFinancialYearBounds('2026-27');
  assert.equal(bounds.startDate.toISOString().slice(0, 10), '2026-04-01');
  assert.equal(bounds.endDate.toISOString().slice(0, 10), '2027-03-31');

  const ymdBounds = getFinancialYearYmdBounds('2026-27');
  assert.equal(ymdBounds.startYmd, '2026-04-01');
  assert.equal(ymdBounds.endYmd, '2027-03-31');
});

test('amountToIndianWords formats Rupees and Paise in Indian system', () => {
  assert.equal(
    amountToIndianWords(15316.4),
    'Fifteen Thousand Three Hundred Sixteen Rupees and Forty Paise Only.'
  );
  assert.equal(
    amountToIndianWords(12980),
    'Twelve Thousand Nine Hundred Eighty Rupees Only.'
  );
});

test('P&L and GST excluding-tax math follows Indian accounting formula', () => {
  const salesExclGst = 100000;
  const openingStock = 40000;
  const purchasesExclGst = 50000;
  const closingStock = 30000;
  const expenses = 12000;

  const cogs = round2(openingStock + purchasesExclGst - closingStock);
  const grossProfit = round2(salesExclGst - cogs);
  const netProfit = round2(grossProfit - expenses);

  assert.equal(cogs, 60000);
  assert.equal(grossProfit, 40000);
  assert.equal(netProfit, 28000);

  const outputGst = 18000;
  const inputGst = 9000;
  assert.equal(round2(outputGst - inputGst), 9000);
});

test('Encrypted backup round-trip protects data with AES-256-GCM', () => {
  const sample = {
    version: 1,
    collections: { invoices: [{ serialNumber: '884', grandTotal: 15316.4 }] },
  };
  const encrypted = encryptBackupPayload(sample, 'SecretPass123');
  assert.equal(encrypted.cipher, 'aes-256-gcm');
  assert.ok(encrypted.ciphertext);

  const decrypted = decryptBackupPayload(encrypted, 'SecretPass123');
  assert.deepEqual(decrypted, sample);

  assert.throws(() => decryptBackupPayload(encrypted, 'WrongPass'), /Wrong passphrase/);
});
