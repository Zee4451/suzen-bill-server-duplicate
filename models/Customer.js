import mongoose from 'mongoose';

const customerAddressSchema = new mongoose.Schema(
  {
    label: {
      type: String,
      trim: true,
      default: 'Main Address',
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
    placeOfSupply: {
      type: String,
      trim: true,
      default: '',
    },
    isDefault: {
      type: Boolean,
      default: false,
    },
  },
  { _id: true }
);

const customerRateSchema = new mongoose.Schema(
  {
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Product',
      default: null,
    },
    productName: {
      type: String,
      required: true,
      trim: true,
    },
    unit: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      default: 'LTR',
    },
    rate: {
      type: Number,
      required: true,
      min: 0,
    },
    updatedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: true }
);

const customerSchema = new mongoose.Schema(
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
    placeOfSupply: {
      type: String,
      trim: true,
      default: '',
    },
    addresses: {
      type: [customerAddressSchema],
      default: [],
    },
    customRates: {
      type: [customerRateSchema],
      default: [],
    },
    phone: {
      type: String,
      trim: true,
      default: '',
    },
    notes: {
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
      enum: ['Dr', 'Cr'],
      default: 'Dr',
    },
    lastBillId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Invoice',
      default: null,
    },
  },
  { timestamps: true }
);

customerSchema.index({ name: 'text', gstin: 'text', placeOfSupply: 'text' });

const Customer = mongoose.model('Customer', customerSchema);
export default Customer;
