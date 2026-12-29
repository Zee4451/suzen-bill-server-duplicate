import mongoose from 'mongoose';

const auditLogSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    userName: {
      type: String,
      trim: true,
      default: 'System',
    },
    userEmail: {
      type: String,
      trim: true,
      default: '',
    },
    action: {
      type: String,
      enum: ['CREATE', 'UPDATE', 'CANCEL', 'RESTORE', 'DELETE', 'PERMANENT_DELETE'],
      required: true,
      index: true,
    },
    entityType: {
      type: String,
      enum: [
        'Invoice',
        'Payment',
        'Purchase',
        'Expense',
        'Customer',
        'Supplier',
        'Product',
        'Stock',
        'Settings',
      ],
      required: true,
      index: true,
    },
    entityId: {
      type: String,
      required: true,
      index: true,
    },
    entityLabel: {
      type: String,
      trim: true,
      default: '',
    },
    summary: {
      type: String,
      required: true,
      trim: true,
    },
    changes: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
  },
  { timestamps: true }
);

auditLogSchema.index({ createdAt: -1 });

const AuditLog = mongoose.model('AuditLog', auditLogSchema);
export default AuditLog;
