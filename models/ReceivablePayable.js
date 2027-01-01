import mongoose from 'mongoose';
import { normalizeYmd, todayYmd } from '../utils/dateUtils.js';

const rpPaymentEntrySchema = new mongoose.Schema(
  {
    date: {
      type: String,
      required: true,
      default: () => todayYmd(),
      set: (v) => normalizeYmd(v) || todayYmd(),
    },
    amount: {
      type: Number,
      required: true,
      min: 0.01,
    },
    mode: {
      type: String,
      enum: ['Cash', 'UPI', 'Bank', 'Cheque', 'Other'],
      default: 'Cash',
    },
    reference: {
      type: String,
      trim: true,
      default: '',
    },
    note: {
      type: String,
      trim: true,
      default: '',
    },
    recordedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  { timestamps: true }
);

const receivablePayableSchema = new mongoose.Schema(
  {
    recordType: {
      type: String,
      enum: ['receivable', 'payable'],
      required: true,
      index: true,
    },
    partyName: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    partyPhone: {
      type: String,
      trim: true,
      default: '',
    },
    referenceNo: {
      type: String,
      trim: true,
      default: '',
    },
    recordDate: {
      type: String,
      required: true,
      default: () => todayYmd(),
      set: (v) => normalizeYmd(v) || todayYmd(),
      index: true,
    },
    dueDate: {
      type: String,
      default: null,
      set: (v) => (v ? normalizeYmd(v) : null),
      index: true,
    },
    originalAmount: {
      type: Number,
      required: true,
      min: 0.01,
    },
    paidAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    balanceAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    status: {
      type: String,
      enum: ['Pending', 'Partly Paid', 'Settled', 'Overdue'],
      default: 'Pending',
      index: true,
    },
    notes: {
      type: String,
      trim: true,
      default: '',
    },
    paymentHistory: {
      type: [rpPaymentEntrySchema],
      default: [],
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
  },
  { timestamps: true }
);

const ReceivablePayable = mongoose.model('ReceivablePayable', receivablePayableSchema);
export default ReceivablePayable;
