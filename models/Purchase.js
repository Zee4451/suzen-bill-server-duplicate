import mongoose from 'mongoose';
import { normalizeYmd, todayYmd } from '../utils/dateUtils.js';

const purchaseItemSchema = new mongoose.Schema(
  {
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Product',
      default: null,
    },
    name: { type: String, required: true, trim: true },
    hsnCode: { type: String, trim: true, default: '' },
    quantity: { type: Number, required: true, min: 0 },
    unit: { type: String, trim: true, uppercase: true, default: 'LTR' },
    unitCount: { type: Number, default: null, min: 0 },
    packUnit: { type: String, trim: true, uppercase: true, default: '' },
    rate: { type: Number, required: true, min: 0 },
    amount: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const purchaseSchema = new mongoose.Schema(
  {
    billNumber: {
      type: String,
      required: true,
      trim: true,
    },
    purchaseDate: {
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
    },
    financialYear: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    supplierId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Supplier',
      required: true,
      index: true,
    },
    supplierName: {
      type: String,
      required: true,
      trim: true,
    },
    supplierGstin: {
      type: String,
      trim: true,
      uppercase: true,
      default: '',
    },
    items: {
      type: [purchaseItemSchema],
      default: [],
    },
    description: {
      type: String,
      trim: true,
      default: '',
    },
    taxableAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    taxType: {
      type: String,
      enum: ['CGST_SGST', 'IGST'],
      default: 'CGST_SGST',
    },
    cgstRate: { type: Number, default: 9, min: 0 },
    cgstAmount: { type: Number, default: 0, min: 0 },
    sgstRate: { type: Number, default: 9, min: 0 },
    sgstAmount: { type: Number, default: 0, min: 0 },
    igstRate: { type: Number, default: 0, min: 0 },
    igstAmount: { type: Number, default: 0, min: 0 },
    itcEligible: {
      type: Boolean,
      default: true,
    },
    totalAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    paidAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    balanceDue: {
      type: Number,
      default: 0,
      min: 0,
    },
    paymentStatus: {
      type: String,
      enum: ['Unpaid', 'Partly Paid', 'Paid', 'Overdue'],
      default: 'Unpaid',
    },
    notes: {
      type: String,
      trim: true,
      default: '',
    },
    isCancelled: {
      type: Boolean,
      default: false,
      index: true,
    },
    cancelledAt: {
      type: Date,
      default: null,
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

const Purchase = mongoose.model('Purchase', purchaseSchema);
export default Purchase;
