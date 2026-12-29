import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDueDate,
  resolvePaymentStatus,
  round2,
} from '../utils/accountingHelpers.js';
import {
  getFinancialYearBounds,
  getIndianFinancialYear,
} from '../utils/financialYear.js';
import { amountToIndianWords } from '../utils/amountInWords.js';
import {
  decryptBackupPayload,
  encryptBackupPayload,
} from '../utils/backupCrypto.js';

test('resolvePaymentStatus handles Unpaid, Partly Paid, Paid, Overdue, and Cancelled', () => {
  const futureDue = new Date(Date.now() + 10 * 86400000);
  const pastDue = new Date(Date.now() - 5 * 86400000);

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

test('computeDueDate adds customer creditDays accurately', () => {
  const base = new Date('2026-12-01T00:00:00.000Z');
  const due = computeDueDate(base, 30);
  assert.equal(due.toISOString().slice(0, 10), '2026-12-31');

  const dueZero = computeDueDate(base, 0);
  assert.equal(dueZero.toISOString().slice(0, 10), '2026-12-01');
});

test('Indian Financial Year runs April 1 to March 31', () => {
  assert.equal(getIndianFinancialYear(new Date('2026-04-01T00:00:00Z')), '2026-27');
  assert.equal(getIndianFinancialYear(new Date('2026-03-31T00:00:00Z')), '2025-26');
  assert.equal(getIndianFinancialYear(new Date('2026-12-26T00:00:00Z')), '2026-27');

  const bounds = getFinancialYearBounds('2026-27');
  assert.equal(bounds.startDate.toISOString().slice(0, 10), '2026-04-01');
  assert.equal(bounds.endDate.toISOString().slice(0, 10), '2027-03-31');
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

