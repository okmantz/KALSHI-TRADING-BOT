// fees.js — Kalshi fee model.
// Standard (quadratic) taker fee: ceil_to_cent(0.07 * mult * C * P * (1-P)).
// Maker fee applies only to series whose fee_type includes maker fees: 0.0175 * ... (combo: 0.035).
// Source: Kalshi fee schedule. Rates can change — the Series object exposes fee_type / fee_multiplier,
// and the engine reads those per series. If the exchange rounds to centicents the true fee is a hair
// lower than we assume here, so this model is conservative.

export const TAKER_RATE = 0.07;
export const MAKER_RATE = 0.0175;
export const COMBO_MAKER_RATE = 0.035;

export function feeRate(role, feeType = 'quadratic') {
  if (role === 'maker') {
    if (feeType === 'quadratic_with_maker_fees') return MAKER_RATE;
    if (feeType === 'quadratic_with_combo_maker_fees') return COMBO_MAKER_RATE;
    return 0; // quadratic and flat series: resting orders are free
  }
  return TAKER_RATE; // 'flat' schedules are not modelled — treat as quadratic taker (conservative)
}

/** total fee in dollars for `count` contracts at price `price` (dollars) */
export function feeDollars({ price, count, role = 'taker', feeType = 'quadratic', multiplier = 1 }) {
  if (!(count > 0) || !(price > 0) || !(price < 1)) return 0;
  const raw = feeRate(role, feeType) * (multiplier || 1) * count * price * (1 - price);
  return Math.ceil(raw * 100 - 1e-9) / 100;
}

export const feePerContract = (opts) => (opts.count > 0 ? feeDollars(opts) / opts.count : 0);
