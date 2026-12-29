import mongoose from 'mongoose';

const expenseSchema = new mongoose.Schema(
  {
    expenseDate: {
      type: Date,
      required: true,
      default: Date.now,
      index: true,
    },
    financialYear: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    category: {
      type: String,
      enum: ['freight', 'hammali', 'salary', 'rent', 'other'],
      required: true,
      default: 'other',
      index: true,
    },
    description: {
      type: String,
      required: true,
      trim: true,
    },
    paidTo: {
      type: String,
      trim: true,
      default: '',
    },
    amount: {
      type: Number,
      required: true,
      min: 0,
    },
    paymentMode: {
      type: String,
      enum: ['Cash', 'UPI', 'Bank', 'Cheque'],
      default: 'Cash',
    },
    referenceNumber: {
      type: String,
      trim: true,
      default: '',
    },
    notes: {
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

const Expense = mongoose.model('Expense', expenseSchema);
export default Expense;
