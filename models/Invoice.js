import mongoose from 'mongoose';
import { normalizeYmd, todayYmd } from '../utils/dateUtils.js';

const invoiceItemSchema = new mongoose.Schema(
  {
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Product',
      default: null,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    packingNote: {
      type: String,
      trim: true,
      default: '',
    },
    usageNote: {
      type: String,
      trim: true,
      default: '',
    },
    hsnCode: {
      type: String,
      trim: true,
      default: '',
    },
    quantity: {
      type: Number,
      required: true,
      min: 0,
    },
    unit: {
      type: String,
      trim: true,
      uppercase: true,
      default: 'LTR',
    },
    unitCount: {
      type: Number,
      default: null,
      min: 0,
    },
    packUnit: {
      type: String,
      trim: true,
      uppercase: true,
      default: '',
    },
    rate: {
      type: Number,
      required: true,
      min: 0,
    },
    gstRate: {
      type: Number,
      default: null,
      min: 0,
      max: 100,
    },
    amount: {
      type: Number,
      required: true,
      min: 0,
    },
  },
  { _id: false }
);

const invoiceSchema = new mongoose.Schema(
  {
    serialNumber: {
      type: String,
      required: true,
      trim: true,
    },
    serialNumeric: {
      type: Number,
      default: null,
    },
    financialYear: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    invoiceDate: {
      type: String,
      required: true,
      default: () => todayYmd(),
      set: (v) => normalizeYmd(v) || todayYmd(),
      index: true,
    },
    purchaseOrderNumber: {
      type: String,
      trim: true,
      default: '',
    },
    vehicleNumber: {
      type: String,
      trim: true,
      uppercase: true,
      default: '',
    },
    showVehicleNumber: {
      type: Boolean,
      default: true,
    },
    showStampSeal: {
      type: Boolean,
      default: true,
    },
    copyTypes: {
      originalForBuyer: { type: Boolean, default: true },
      duplicateForTransporter: { type: Boolean, default: false },
      triplicateOfficeCopy: { type: Boolean, default: false },
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      default: null,
    },
    customer: {
      addressLabel: { type: String, trim: true, default: '' },
      name: { type: String, required: true, trim: true },
      address: { type: String, trim: true, default: '' },
      gstin: { type: String, trim: true, uppercase: true, default: '' },
      state: { type: String, trim: true, default: '' },
      stateCode: { type: String, trim: true, default: '' },
      placeOfSupply: { type: String, trim: true, default: '' },
    },
    items: {
      type: [invoiceItemSchema],
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length > 0,
        message: 'At least one product item is required',
      },
    },
    subTotal: { type: Number, required: true, min: 0 },
    hammaliFreight: { type: Number, default: 0, min: 0 },
    taxableValue: { type: Number, required: true, min: 0 },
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
    roundOff: { type: Number, default: 0 },
    grandTotal: { type: Number, required: true, min: 0 },
    amountInWords: { type: String, trim: true, default: '' },
    dueDate: {
      type: String,
      default: null,
      set: (v) => (v ? normalizeYmd(v) : null),
      index: true,
    },
    paidAmount: { type: Number, default: 0, min: 0 },
    balanceDue: { type: Number, default: 0, min: 0 },
    paymentStatus: {
      type: String,
      enum: ['Unpaid', 'Partly Paid', 'Paid', 'Overdue'],
      default: 'Unpaid',
      index: true,
    },
    isCancelled: { type: Boolean, default: false, index: true },
    cancelledAt: { type: Date, default: null },
    cancelReason: { type: String, trim: true, default: '' },
    isDeleted: { type: Boolean, default: false, index: true },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// Index serial numbers per financial year for fast lookup (duplicates are allowed)
invoiceSchema.index({ financialYear: 1, serialNumber: 1 });

const Invoice = mongoose.model('Invoice', invoiceSchema);
export default Invoice;
