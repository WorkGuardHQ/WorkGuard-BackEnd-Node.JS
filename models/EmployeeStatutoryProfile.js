const mongoose = require('mongoose');
const tenantPlugin = require('../plugins/tenant.plugin');
const { Schema } = mongoose;

const schema = new Schema({
  tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  user:     { type: Schema.Types.ObjectId, ref: 'User', required: true },
  //nationality:    { type: String, default: null },   // ISO-2
  firstInsuredAt: { type: Date, default: null },     // date-only
  tags: [{ type: String }],
  declaredWages: [{ _id: false, schemeCode: String, amount: Number, fromYM: Number }],
  openingBalances: [{ _id: false, schemeCode: String, fiscalStartYM: Number, months: Number, taxable: Number, tax: Number }],
}, { timestamps: true });

schema.index({ tenantId: 1, user: 1 }, { unique: true });
schema.plugin(tenantPlugin);
module.exports = mongoose.model('EmployeeStatutoryProfile', schema);