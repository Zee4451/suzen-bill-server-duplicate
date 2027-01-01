import mongoose from 'mongoose';

const settingsSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      default: 'company_settings',
      unique: true,
    },
    companyName: {
      type: String,
      required: true,
      trim: true,
      default: 'SUZEN CHEMICALS & SURFOCANTS',
    },
    address: {
      type: String,
      trim: true,
      default: '22, New Khijrabad Colony, Khajrana, Indore (M.P.) 452016 INDIA',
    },
    phones: {
      type: String,
      trim: true,
      default: '+91 9893310058, 7880035169',
    },
    logoUrl: {
      type: String,
      default: '',
    },
    signatureUrl: {
      type: String,
      default: '',
    },
    stampUrl: {
      type: String,
      default: '',
    },
    gstin: {
      type: String,
      trim: true,
      uppercase: true,
      default: '23AYHPK9454D1ZF',
    },
    state: {
      type: String,
      trim: true,
      default: 'Madhya Pradesh',
    },
    stateCode: {
      type: String,
      trim: true,
      default: '23',
    },
    bankName: {
      type: String,
      trim: true,
      default: 'CANARA BANK',
    },
    bankBranch: {
      type: String,
      trim: true,
      default: 'KHAJRANA BRANCH',
    },
    accountNumber: {
      type: String,
      trim: true,
      default: '78061010002626',
    },
    ifscCode: {
      type: String,
      trim: true,
      uppercase: true,
      default: 'CNRB0017806',
    },
    terms: {
      type: [String],
      default: [
        'Goods once sold will not be taken back.',
        'We are not responsible for any claim made by any individual / Company or organization for the product.',
        'No Money back Guarantee.',
        'Subject to Madhya Pradesh Jurisdiction.',
      ],
    },
    startingSerialNumber: {
      type: Number,
      default: 885,
      min: 1,
    },
    defaultCgstRate: {
      type: Number,
      default: 9,
      min: 0,
    },
    defaultSgstRate: {
      type: Number,
      default: 9,
      min: 0,
    },
    defaultIgstRate: {
      type: Number,
      default: 18,
      min: 0,
    },
    lowStockDefault: {
      type: Number,
      default: 50,
      min: 0,
    },
    allowDuplicateBills: {
      type: Boolean,
      default: false,
    },
    allowRepeatedSerialNumbers: {
      type: Boolean,
      default: false,
    },
    ownerPinHash: {
      type: String,
      default: '',
    },
    ownerPinVersion: {
      type: Number,
      default: 0,
    },
  },
  { timestamps: true }
);

const Settings = mongoose.model('Settings', settingsSchema);
export default Settings;
