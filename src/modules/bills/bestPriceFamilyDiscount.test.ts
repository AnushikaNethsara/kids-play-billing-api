import { describe, it, expect } from 'vitest';
import {
  calculateBillTotals,
  isMultiChildDiscountEligible,
  playBase,
  playChildrenOnItems,
  priceSession,
  priceSessionBestOf,
  type SessionRateSnapshot,
} from './billCalculator';
import { DiscountType } from '../../common/constants/billStatus';
import {
  OvertimeMode,
  RoundingMode,
  SessionPricingMode,
} from '../../common/constants/pricingModes';

/**
 * Packages excluded from the family (multi-child) discount, and best price compared after
 * that discount - see docs/multi-child-discount.md. The business's two packages as
 * configured in production:
 * - SUPER: LKR 600 / 500 / 400 / 400 per hour, 10m grace, extra per minute, nearest 10.
 * - MINI: LKR 350 per 30m, 5m grace, excluded from the family discount.
 * The same numbers are pinned in mobile/KidsPlayCashier/src/lib/bestPriceFamilyDiscount.test.ts.
 */
const SUPER: SessionRateSnapshot = {
  pricingMode: SessionPricingMode.TIERED_HOURLY,
  unitPrice: 60_000,
  rateDurationMinutes: 60,
  graceMinutes: 10,
  tieredPricing: {
    hourlyRates: [60_000, 50_000, 40_000, 40_000],
    overtimeMode: OvertimeMode.PER_MINUTE,
    overtimeBlockMinutes: 15,
    roundingStep: 1_000,
    roundingMode: RoundingMode.NEAREST,
  },
  multiChildDiscountEligible: true,
};

const MINI: SessionRateSnapshot = {
  pricingMode: SessionPricingMode.BLOCK_WITH_GRACE,
  unitPrice: 35_000,
  rateDurationMinutes: 30,
  graceMinutes: 5,
  multiChildDiscountEligible: false,
};

/** The same Mini Play, as a ticket from before the setting carries it: no flag at all. */
const MINI_LEGACY: SessionRateSnapshot = {
  pricingMode: SessionPricingMode.BLOCK_WITH_GRACE,
  unitPrice: 35_000,
  rateDurationMinutes: 30,
  graceMinutes: 5,
};

const CHECK_IN = new Date('2026-12-21T04:00:00.000Z');

function bestOf(
  rates: [SessionRateSnapshot, ...SessionRateSnapshot[]],
  minutes: number,
  multiChildPercentage?: number,
) {
  return priceSessionBestOf({
    checkInAt: CHECK_IN,
    checkOutAt: new Date(CHECK_IN.getTime() + minutes * 60_000),
    rates,
    minimumBillableMinutes: 0,
    multiChildPercentage,
  });
}

describe('isMultiChildDiscountEligible', () => {
  it('excludes only an explicit false', () => {
    expect(isMultiChildDiscountEligible({ multiChildDiscountEligible: false })).toBe(false);
    expect(isMultiChildDiscountEligible({ multiChildDiscountEligible: true })).toBe(true);
    expect(isMultiChildDiscountEligible({})).toBe(true);
    expect(isMultiChildDiscountEligible({ multiChildDiscountEligible: null })).toBe(true);
  });
});

describe('priceSessionBestOf after the family discount', () => {
  it('prices the two packages as the admin cards show', () => {
    expect(priceSession(MINI, 25).lineTotal).toBe(35_000);
    expect(priceSession(MINI, 42).lineTotal).toBe(49_000);
    expect(priceSession(MINI, 48).lineTotal).toBe(56_000);
    expect(priceSession(SUPER, 48).lineTotal).toBe(60_000);
    expect(priceSession(SUPER, 90).lineTotal).toBe(85_000);
    expect(priceSession(SUPER, 71).lineTotal).toBe(69_000);
  });

  it('example 4: 3 kids, 48 minutes, 20% - Super Play less 20% (480) beats Mini Play in full (560)', () => {
    const result = bestOf([MINI, SUPER], 48, 20);
    expect(result.index).toBe(1);
    expect(result.rate).toBe(SUPER);
    expect(result.breakdown.lineTotal).toBe(60_000);
    expect(result.chosenLineTotal).toBe(56_000);
  });

  it('example 2: 2 kids, 25 minutes, 10% - Mini Play in full (350) still beats Super Play less 10% (540)', () => {
    const result = bestOf([MINI, SUPER], 25, 10);
    expect(result.index).toBe(0);
    expect(result.breakdown.lineTotal).toBe(35_000);
  });

  it('example 5: 4 kids, 42 minutes, 25% - Super Play less 25% (450) beats Mini Play (490)', () => {
    expect(bestOf([MINI, SUPER], 42, 25).rate).toBe(SUPER);
    expect(bestOf([SUPER, MINI], 42, 25).rate).toBe(SUPER);
  });

  it.each([
    // [percentage, last minute Mini Play is still cheaper, first minute Super Play wins]
    [10, 46, 47],
    [20, 41, 42],
    [25, 38, 39],
  ])('at %i%% switches to Super Play after %i minutes', (percentage, miniUntil, superFrom) => {
    expect(bestOf([MINI, SUPER], miniUntil, percentage).rate).toBe(MINI);
    expect(bestOf([SUPER, MINI], miniUntil, percentage).rate).toBe(MINI);
    expect(bestOf([MINI, SUPER], superFrom, percentage).rate).toBe(SUPER);
    expect(bestOf([SUPER, MINI], superFrom, percentage).rate).toBe(SUPER);
  });

  it.each([5, 23, 30, 35, 41, 45, 48, 51, 52, 60, 66, 90, 131, 240])(
    'at %i minutes the family never pays more than the cheapest option after the discount',
    (minutes) => {
      for (const percentage of [0, 10, 20, 25]) {
        const netMini = priceSession(MINI, minutes).lineTotal * 100;
        const netSuper = priceSession(SUPER, minutes).lineTotal * (100 - percentage);
        const result = bestOf([MINI, SUPER], minutes, percentage);
        const net = result.breakdown.lineTotal * (result.rate === SUPER ? 100 - percentage : 100);
        expect(net).toBe(Math.min(netMini, netSuper));
      }
    },
  );

  it('with no percentage is exactly the plain cheapest-list-price rule', () => {
    for (const minutes of [25, 41, 42, 48, 51, 52, 90]) {
      const cheapest = Math.min(
        priceSession(MINI, minutes).lineTotal,
        priceSession(SUPER, minutes).lineTotal,
      );
      expect(bestOf([MINI, SUPER], minutes).breakdown.lineTotal).toBe(cheapest);
      expect(bestOf([MINI, SUPER], minutes, 0).breakdown.lineTotal).toBe(cheapest);
    }
    // 48 minutes: Mini Play's 560 is the lower list price, so with no family discount it wins.
    expect(bestOf([MINI, SUPER], 48, 0).rate).toBe(MINI);
  });

  it('when every package is eligible, picks the same package as the list price would', () => {
    for (const minutes of [25, 42, 48, 51, 52, 90]) {
      expect(bestOf([MINI_LEGACY, SUPER], minutes, 20).index).toBe(
        bestOf([MINI_LEGACY, SUPER], minutes).index,
      );
    }
  });

  it('treats a rate with no flag (a ticket from before the setting) as eligible', () => {
    // Both discounted at 20%: Mini Play's 560 list price is still the lower.
    expect(bestOf([MINI_LEGACY, SUPER], 48, 20).rate).toBe(MINI_LEGACY);
  });

  it('on a tie after the discount, charges the lower list price', () => {
    const excluded48: SessionRateSnapshot = {
      pricingMode: SessionPricingMode.PRORATA,
      unitPrice: 48_000,
      rateDurationMinutes: 60,
      graceMinutes: 0,
      multiChildDiscountEligible: false,
    };
    const eligible60: SessionRateSnapshot = {
      pricingMode: SessionPricingMode.PRORATA,
      unitPrice: 60_000,
      rateDurationMinutes: 60,
      graceMinutes: 0,
    };
    // 480 in full against 600 less 20% = 480: the family pays the same, the books show less.
    expect(bestOf([eligible60, excluded48], 60, 20).rate).toBe(excluded48);
    expect(bestOf([excluded48, eligible60], 60, 20).rate).toBe(excluded48);
  });

  it('keeps the chosen package on a full tie', () => {
    const twin: SessionRateSnapshot = { ...SUPER };
    expect(bestOf([SUPER, twin], 48, 20).index).toBe(0);
  });

  it('ignores a percentage out of range rather than mispricing', () => {
    expect(bestOf([MINI, SUPER], 48, Number.NaN).rate).toBe(MINI);
    expect(bestOf([MINI, SUPER], 48, -5).rate).toBe(MINI);
    // Over 100% is treated as 100%: every eligible rate is free, so Super Play wins.
    expect(bestOf([MINI, SUPER], 48, 150).rate).toBe(SUPER);
  });
});

describe('the family discount with an excluded package on the bill', () => {
  const ticket = (lineTotal: number, children: number, multiChildDiscountEligible?: boolean) => ({
    kind: 'PLAY',
    quantity: children,
    playSessionId: 'session',
    lineTotal,
    multiChildDiscountEligible,
  });

  it('still counts the children on the excluded package toward the family size', () => {
    expect(playChildrenOnItems([ticket(35_000, 1, false), ticket(170_000, 2, true)])).toBe(3);
  });

  it('leaves the excluded play time out of what the discount is taken from', () => {
    expect(playBase([ticket(35_000, 1, false), ticket(170_000, 2, true)])).toBe(170_000);
    expect(playBase([ticket(35_000, 1), ticket(170_000, 2)])).toBe(205_000);
  });

  it('example 7: one child on Mini Play, two on Super Play - 20% off the Super Play part only', () => {
    const totals = calculateBillTotals({
      items: [ticket(35_000, 1, false), ticket(85_000, 1, true), ticket(85_000, 1, true)],
      discountType: DiscountType.NONE,
      discountValue: 0,
      taxEnabled: false,
      taxPercentage: 0,
      multiChildPercentage: 20,
    });
    expect(totals).toMatchObject({
      subtotal: 205_000,
      multiChildDiscount: 34_000,
      grandTotal: 171_000,
    });
  });

  it('gives nothing when every play line is excluded', () => {
    const totals = calculateBillTotals({
      items: [ticket(70_000, 2, false)],
      discountType: DiscountType.NONE,
      discountValue: 0,
      taxEnabled: false,
      taxPercentage: 0,
      multiChildPercentage: 10,
    });
    expect(totals).toMatchObject({
      subtotal: 70_000,
      multiChildDiscount: 0,
      discount: 0,
      grandTotal: 70_000,
    });
  });
});
