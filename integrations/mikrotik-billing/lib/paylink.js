'use strict';
/**
 * Online pay-link dispatcher. Picks the active gateway and returns a checkout URL
 * for an invoice. Used by the non-payment portal and customer portal so they stay
 * gateway-agnostic.
 *
 * PAYMENT_PROVIDER = 'paymongo' | 'xendit' | 'auto' (default).
 *   auto → PayMongo if configured, else Xendit.
 */
function activeProvider() {
  const pref = String(process.env.PAYMENT_PROVIDER || 'auto').toLowerCase();
  const hasPM = !!process.env.PAYMONGO_SECRET_KEY;
  const hasXD = !!process.env.XENDIT_API_KEY;
  if (pref === 'paymongo') return hasPM ? 'paymongo' : (hasXD ? 'xendit' : null);
  if (pref === 'xendit')   return hasXD ? 'xendit' : (hasPM ? 'paymongo' : null);
  // auto
  if (hasPM) return 'paymongo';
  if (hasXD) return 'xendit';
  return null;
}

async function createCheckoutForInvoice(invoiceId) {
  const provider = activeProvider();
  if (provider === 'paymongo') return require('../routes/paymongo').createCheckoutForInvoice(invoiceId);
  if (provider === 'xendit')   return require('../routes/gateway').createCheckoutForInvoice(invoiceId);
  throw Object.assign(new Error('No online payment gateway is configured. Add PayMongo or Xendit keys in System → Integrations.'), { status: 400 });
}

async function createCheckoutForAdvance(preview) {
  const provider = activeProvider();
  if (provider === 'paymongo') return require('../routes/paymongo').createCheckoutForAdvance(preview);
  if (provider === 'xendit') return require('../routes/gateway').createCheckoutForAdvance(preview);
  throw Object.assign(new Error('No online payment gateway is configured. Add PayMongo or Xendit keys in System → Integrations.'), { status: 400 });
}

async function createCheckoutForBalance(preview) {
  const provider = activeProvider();
  if (provider === 'paymongo') return require('../routes/paymongo').createCheckoutForBalance(preview);
  if (provider === 'xendit') return require('../routes/gateway').createCheckoutForBalance(preview);
  throw Object.assign(new Error('No online payment gateway is configured. Add PayMongo or Xendit keys in System → Integrations.'), { status: 400 });
}

module.exports = { activeProvider, createCheckoutForInvoice, createCheckoutForAdvance, createCheckoutForBalance };
