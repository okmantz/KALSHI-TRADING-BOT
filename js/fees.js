// fees.js — Kalshi fee model.
// Standard (quadratic) taker fee: 0.07 * mult * C * P * (1-P).
// Maker fee applies only to series whose fee_type includes maker fees: 0.0175 * ... (combo: 0.035).
// Rounding (fee schedule of 7 July 2026 and docs.kalshi.com/getting_started/fee_rounding): fee + position cost is rounded up to a
// centicent for direct members, which is any account opened on Kalshi's own app or website (API keys included). Until v6.8 this file
// rounded every order up to a whole cent, which overstated the fee on small orders and made a small account skip bets it could take.
// The engine reads fee_type / fee_multiplier per series. Booked live trades always use the fee Kalshi reports.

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
  // fee + position cost is rounded up to a centicent ($0.0001): the rule for accounts opened directly with Kalshi
  const cost = count * price;
  return Math.max(0, Math.round((Math.ceil((cost + raw) * 1e4 - 1e-6) / 1e4 - cost) * 1e8) / 1e8);
}

export const feePerContract = (opts) => (opts.count > 0 ? feeDollars(opts) / opts.count : 0);
