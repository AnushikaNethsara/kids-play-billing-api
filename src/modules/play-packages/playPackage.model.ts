import { Schema, model, type HydratedDocument, Types } from 'mongoose';
import {
  DEFAULT_SESSION_PRICING_MODE,
  SessionPricingMode,
  type TieredPricing,
} from '../../common/constants/pricingModes';
import { tieredPricingSchema } from './tieredPricing.schema';

export interface PlayPackageDocument {
  name: string;
  /**
   * Under PRORATA this is the rate denominator: `price` buys this many minutes. Under
   * BLOCK_WITH_GRACE it is the block length: each started block costs `price` in full.
   * Under TIERED_HOURLY it is always 60, and `price` mirrors the 1st hour's rate, so lists
   * and older clients still show a sensible "from" price.
   */
  durationMinutes: number;
  price: number;
  /**
   * How time is turned into money for this package. Snapshotted onto every session at
   * check-in, so editing it never reprices a child already in the play area.
   */
  pricingMode: SessionPricingMode;
  /**
   * Minutes of overrun forgiven after each completed block before the next charge starts.
   * BLOCK_WITH_GRACE and TIERED_HOURLY only; kept on the package while the mode is PRORATA
   * so flipping the mode back does not lose the value.
   */
  graceMinutes: number;
  /**
   * The hourly rates, overtime and rounding of a TIERED_HOURLY package. Null on every other
   * package; like `graceMinutes` it is kept when the mode changes away and back.
   */
  tieredPricing: TieredPricing | null;
  /**
   * Best-price group. Active packages sharing a group are compared at checkout and the
   * cheapest is charged - see docs/best-price.md. Null (the default, and absent on older
   * packages) takes part in no comparison, so the package prices exactly as before.
   * Stored trimmed and lower-cased, so "Standard" and "standard " are one group.
   */
  priceGroup: string | null;
  /**
   * Whether the multi-child ("family") discount applies to play time charged under this
   * package - see docs/multi-child-discount.md. Snapshotted onto every ticket at check-in,
   * like the price. Children on an excluded package still count toward the family size;
   * only their play time is charged in full. True by default, and absent (so true) on
   * packages saved before the setting existed.
   */
  multiChildDiscountEligible: boolean;
  isActive: boolean;
  description: string;
  sortOrder: number;
  createdBy: Types.ObjectId | null;
  updatedBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

export type PlayPackageHydrated = HydratedDocument<PlayPackageDocument>;

const playPackageSchema = new Schema<PlayPackageDocument>(
  {
    name: { type: String, required: true, trim: true },
    durationMinutes: { type: Number, required: true, min: 1 },
    // Stored as integer minor units (LKR cents), never floating point.
    price: { type: Number, required: true, min: 0 },
    pricingMode: {
      type: String,
      enum: Object.values(SessionPricingMode),
      default: DEFAULT_SESSION_PRICING_MODE,
    },
    graceMinutes: { type: Number, default: 0, min: 0 },
    tieredPricing: { type: tieredPricingSchema, default: null },
    priceGroup: { type: String, default: null },
    multiChildDiscountEligible: { type: Boolean, default: true },
    isActive: { type: Boolean, default: true },
    description: { type: String, default: '' },
    sortOrder: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

// Cashiers list only active packages, sorted for display.
playPackageSchema.index({ isActive: 1, sortOrder: 1 });
// The comparable packages snapshotted onto every check-in.
playPackageSchema.index({ priceGroup: 1, isActive: 1 });

/**
 * Read the pricing fields defensively, the same way settings.model.ts resolves its own.
 * A package saved before pricing modes existed has neither key, and while Mongoose applies
 * the schema default on hydration, the money path does not rely on that: an aggregation or
 * a `.lean()` read sees the raw BSON, where the field is simply absent.
 */
export function resolvePricingMode(
  pkg: Partial<Pick<PlayPackageDocument, 'pricingMode'>>,
): SessionPricingMode {
  switch (pkg.pricingMode) {
    case SessionPricingMode.BLOCK_WITH_GRACE:
    case SessionPricingMode.TIERED_HOURLY:
      return pkg.pricingMode;
    default:
      return DEFAULT_SESSION_PRICING_MODE;
  }
}

export function resolveGraceMinutes(
  pkg: Partial<Pick<PlayPackageDocument, 'graceMinutes'>>,
): number {
  const value = pkg.graceMinutes;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export const PlayPackageModel = model<PlayPackageDocument>('PlayPackage', playPackageSchema);
