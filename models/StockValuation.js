import mongoose from 'mongoose';

const stockValuationSchema = new mongoose.Schema(
  {
    financialYear: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    openingStockValue: {
      type: Number,
      default: 0,
      min: 0,
    },
    manualClosingStockValue: {
      type: Number,
      default: null,
    },
    useAutoClosingStock: {
      type: Boolean,
      default: true,
    },
    notes: {
      type: String,
      trim: true,
      default: '',
    },
  },
  { timestamps: true }
);

const StockValuation = mongoose.model('StockValuation', stockValuationSchema);
export default StockValuation;
