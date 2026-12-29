import mongoose from 'mongoose';

const supplierSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    address: {
      type: String,
      trim: true,
      default: '',
    },
    gstin: {
      type: String,
      trim: true,
      uppercase: true,
      default: '',
    },
    state: {
      type: String,
      trim: true,
      default: '',
    },
    stateCode: {
      type: String,
      trim: true,
      default: '',
    },
    phone: {
      type: String,
      trim: true,
      default: '',
    },
    creditDays: {
      type: Number,
      default: 30,
      min: 0,
    },
    openingBalance: {
      type: Number,
      default: 0,
      min: 0,
    },
    openingBalanceType: {
      type: String,
      enum: ['Cr', 'Dr'],
      default: 'Cr',
    },
    notes: {
      type: String,
      trim: true,
      default: '',
    },
  },
  { timestamps: true }
);

supplierSchema.index({ name: 'text', gstin: 'text' });

const Supplier = mongoose.model('Supplier', supplierSchema);
export default Supplier;
