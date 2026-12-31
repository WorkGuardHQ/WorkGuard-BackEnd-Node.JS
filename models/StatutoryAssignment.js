const mongoose = require('mongoose');
const tenantPlugin = require('../plugins/tenant.plugin');
const { Schema } = mongoose;

const schema = new Schema({
  tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  kind:     { type: String, enum: ['INSURANCE', 'TAX'], required: true },
  scope:    { type: String, enum: ['global', 'branch', 'user'], required: true },
  scopeId:  { type: Schema.Types.ObjectId, default: null },
  scopeKey: { type: String, required: true },
  schemeCodes: [{ type: String }],
  excluded: { type: Boolean, default: false },
  fromYM:   { type: Number, required: true },
  toYM:     { type: Number, default: null },
  active:   { type: Boolean, default: true },
  cancelledAt: { type: Date, default: null },
cancelledBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

schema.index({ tenantId: 1, kind: 1, scopeKey: 1, fromYM: 1 }, { unique: true, partialFilterExpression: { active: true } });
schema.plugin(tenantPlugin);
module.exports = mongoose.model('StatutoryAssignment', schema);