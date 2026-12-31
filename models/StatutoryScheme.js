const mongoose = require('mongoose');
const tenantPlugin = require('../plugins/tenant.plugin');
const { Schema } = mongoose;

// كل document = نسخة سارية من fromYM. التعديل = نسخة جديدة بنفس الـ code.
const schema = new Schema({
  tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  kind:     { type: String, enum: ['INSURANCE', 'TAX'], required: true },
  code:     { type: String, required: true },
  name:     { type: String, required: true },
  countryCode: { type: String, default: null },
  currency: { type: String, required: true },
  fromYM:   { type: Number, required: true },
  toYM:     { type: Number, default: null },
  rules:    { type: Schema.Types.Mixed, required: true },
  active:   { type: Boolean, default: true },
  cancelledAt: { type: Date, default: null },
cancelledBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

schema.index({ tenantId: 1, code: 1, fromYM: 1 }, { unique: true, partialFilterExpression: { active: true } });
schema.plugin(tenantPlugin);
module.exports = mongoose.model('StatutoryScheme', schema);