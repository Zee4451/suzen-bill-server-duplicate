import mongoose from 'mongoose';
import { normalizeYmd, todayYmd } from '../utils/dateUtils.js';

const paymentSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: ['receipt', 'payment'],
      required: true,
      index: true,
    },
    paymentDate: {
      type: String,
      required: true,
      default: () => todayYmd(),
      set: (v) => normalizeYmd(v) || todayYmd(),
      index: true,
    },
    financialYear: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    partyType: {
      type: String,
      enum: ['customer', 'supplier'],
      required: true,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      default: null,
      index: true,
    },
    supplierId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Supplier',
      default: null,
      index: true,
    },
    partyName: {
      type: String,
      required: true,
      trim: true,
    },
    invoiceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Invoice',
      default: null,
      index: true,
    },
    invoiceSerial: {
      type: String,
      trim: true,
      default: '',
    },
    purchaseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Purchase',
      default: null,
      index: true,
    },
    purchaseBillNumber: {
      type: String,
      trim: true,
      default: '',
    },
    isAdvance: {
      type: Boolean,
      default: false,
    },
    amount: {
      type: Number,
      required: true,
      min: 0.01,
    },
    mode: {
      type: String,
      enum: ['Cash', 'UPI', 'Bank', 'Cheque'],
      required: true,
      default: 'Cash',
      index: true,
    },
    referenceNumber: {
      type: String,
      trim: true,
      default: '',
    },
    note: {
      type: String,
      trim: true,
      default: '',
    },
    cancelReason: {
      type: String,
      trim: true,
      default: '',
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
  },
  { timestamps: true }
);

const Payment = mongoose.model('Payment', paymentSchema);
export default Payment;
