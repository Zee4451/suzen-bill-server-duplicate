import mongoose from 'mongoose';

const unitConversionSchema = new mongoose.Schema(
  {
    unit: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
    },
    factorToBase: {
      type: Number,
      required: true,
      min: 0.0001,
    },
  },
  { _id: false }
);

const productSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      index: true,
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
    unit: {
      type: String,
      trim: true,
      uppercase: true,
      default: 'LTR',
    },
    unitConversions: {
      type: [unitConversionSchema],
      default: [],
    },
    defaultRate: {
      type: Number,
      default: 0,
      min: 0,
    },
    costRate: {
      type: Number,
      default: 0,
      min: 0,
    },
    openingQty: {
      type: Number,
      default: 0,
      min: 0,
    },
    openingRate: {
      type: Number,
      default: 0,
      min: 0,
    },
    minStockLevel: {
      type: Number,
      default: 50,
      min: 0,
    },
  },
  { timestamps: true }
);

productSchema.index({ name: 'text', hsnCode: 'text' });

const Product = mongoose.model('Product', productSchema);
export default Product;
