import { Schema, model, type HydratedDocument, Types } from 'mongoose';
import { BillStatus, DiscountType } from '../../common/constants/billStatus';
import {
  DEFAULT_SESSION_PRICING_MODE,
  SessionPricingMode,
  type TieredPricing,
} from '../../common/constants/pricingModes';
import { tieredPricingSchema } from '../play-packages/tieredPricing.schema';
import { PaymentMethod } from '../../common/constants/paymentMethods';
import { BillItemKind } from '../../common/constants/billItemKind';

/**
 * Where a bill came from. TILL is every bill rung up live (and every bill from before this
 * field existed, which carry no such key). MANUAL is a bill an admin typed in later from a
 * paper record because the till could not take it - see docs/manual-bills.md.
 */
export const BillEntrySource = {
  TILL: 'TILL',
  MANUAL: 'MANUAL',
} as const;

export type BillEntrySource = (typeof BillEntrySource)[keyof typeof BillEntrySource];

export interface BillItemSubdocument {
  /**
   * What the line is for - see BillItemKind. Absent on every line written before kinds
   * existed, all of which were PLAY lines; read it through `resolveItemKind`, never raw.
   */
  kind: BillItemKind;
  /**
   * The child on a PLAY line. On a PRODUCT line sold onto a play session, the child it was
   * for; otherwise empty. Unused on a GROUP line, which names the group in `packageName`.
   */
  childName: string;
  /** Set on PLAY lines only. */
  playPackageId: Types.ObjectId | null;
  /**
   * The line's printed name, snapshotted: the package on a PLAY line, the product on a
   * PRODUCT line, and the group (the pre-school's name) on a GROUP line.
   */
  packageName: string;
  /**
   * For a session-billed item this is the RATE denominator: `unitPrice` buys this many
   * minutes. For legacy flat-price items it is descriptive only. On a GROUP line it is
   * always GROUP_RATE_MINUTES (the rate is per child per hour); 0 on a PRODUCT line.
   */
  durationMinutes: number;
  unitPrice: number;
  /** Units on a flat line, the headcount on a GROUP line, meaningless on a session line. */
  quantity: number;
  lineTotal: number;

  /** PRODUCT lines only: the product sold. */
  productId: Types.ObjectId | null;
  /**
   * GROUP lines only: when the visit started and how long it lasted. `visitMinutes` is the
   * time charged for, not the rate denominator - that stays in `durationMinutes`.
   */
  visitAt: Date | null;
  visitMinutes: number | null;

  /**
   * Set only on items billed from a timed play session. Null on bills created through
   * the flat-price `POST /bills` path and on every bill predating play sessions, which
   * is what selects the legacy `unitPrice * quantity` presentation - no data migration
   * was needed to introduce time-based billing.
   */
  playSessionId: Types.ObjectId | null;
  checkInAt: Date | null;
  checkOutAt: Date | null;
  billedMinutes: number | null;

  /**
   * The pricing rule this line was billed under, snapshotted with the rate.
   *
   * Only these inputs are stored, not the resulting split: `lineTotal` stays the sole
   * authority on the money, and a stored split that disagreed with it would be a new way
   * for a bill to contradict itself. Because every input is snapshotted, the split is
   * reproduced exactly whenever it is needed for display - see `toPublicItem`.
   *
   * A flat-price line is always PRORATA with no grace, whatever its package says now.
   */
  pricingMode: SessionPricingMode;
  graceMinutes: number;
  /**
   * The hourly rates, overtime and rounding of a TIERED_HOURLY line. Null on every other
   * line. `lineTotal` already includes the rounding.
   */
  tieredPricing: TieredPricing | null;

  /**
   * Best price: set only on a session line charged under a cheaper comparable package
   * than the one chosen at check-in. Every field above then describes the package
   * charged - which is what the receipt prints - and these keep what was chosen, for the
   * admin only. `chosenLineTotal` is one child's price under the chosen package. Null on
   * every other line, and absent on lines from before best price.
   */
  chosenPlayPackageId: Types.ObjectId | null;
  chosenPackageName: string | null;
  chosenLineTotal: number | null;

  /**
   * PLAY lines: whether the multi-child discount applies to this line, as the package
   * charged said when the line was priced (frozen at check-in for a ticket). Optional
   * because lines from before the setting have no such field; read through
   * `isMultiChildDiscountEligible`, where absent means eligible. Meaningless on GROUP and
   * PRODUCT lines, which the discount never touches.
   */
  multiChildDiscountEligible?: boolean;
}

/** One field an admin correction changed, with its value before and after. */
export interface BillRevisionChange {
  field: string;
  from: unknown;
  to: unknown;
}

/**
 * One admin correction to a paid bill. Embedded on the bill, and pushed in the same
 * atomic update that applies the correction, so a bill can never change without its
 * history recording it - there are no multi-document transactions to lean on here.
 */
export interface BillRevisionSubdocument {
  revision: number;
  editedAt: Date;
  editedBy: Types.ObjectId;
  editedByName: string;
  reason: string;
  changes: BillRevisionChange[];
}

export interface BillDocument {
  billNumber: string | null;
  status: BillStatus;
  customerId: Types.ObjectId | null;
  parentName: string;
  phoneNumber: string;
  items: BillItemSubdocument[];
  subtotal: number;
  discount: number;
  discountType: DiscountType;
  discountValue: number;
  /**
   * The automatic multi-child discount on play time, already included in `discount`
   * (which stays the total of every discount). The percentage and children count are the
   * rule as it applied when the draft was made; completion reuses the percentage. All 0
   * when it did not apply, and absent on bills from before it existed.
   */
  multiChildDiscount: number;
  multiChildDiscountPercentage: number;
  multiChildCount: number;
  tax: number;
  grandTotal: number;
  paidAmount: number;
  balance: number;
  paymentMethod: PaymentMethod | null;
  cashierId: Types.ObjectId;
  cashierName: string;
  notes: string;
  paidAt: Date | null;
  cancelledAt: Date | null;
  cancelledBy: Types.ObjectId | null;
  cancellationReason: string | null;
  refundedAt: Date | null;
  refundedBy: Types.ObjectId | null;
  refundReason: string | null;

  /**
   * Set only when an admin recorded the payment after the fact, dated to the checkout
   * time - the recovery path for a till checkout that was abandoned before payment.
   * `paidAt` (and so the bill number and the day the revenue counts on) is the checkout
   * time; these record when the payment was actually entered, and by whom, so the gap is
   * visible on the bill itself and not only in the audit log. Null on a normal payment.
   */
  paymentRecordedAt: Date | null;
  paymentRecordedBy: Types.ObjectId | null;
  paymentRecordedByName: string | null;

  /**
   * MANUAL on a bill back-entered by an admin from a paper record. Such a bill is always
   * paid dated to its check-out (`paidAt`), so its revenue lands on the day it happened;
   * `paymentRecordedAt/By` say when and by whom it was really entered. The reason and the
   * paper reference (a book page, a slip number) are kept on the bill itself.
   */
  entrySource: BillEntrySource;
  manualEntryReason: string | null;
  manualEntryReference: string | null;

  /**
   * Marks a bill that was rung up to try the system out rather than to take money from a
   * customer - a staff training run, a printer check, a demo. The bill itself is left
   * completely intact (it keeps its bill number, its receipt and its place in the list),
   * but every revenue and dashboard aggregation skips it.
   *
   * A flag rather than a status: a test bill still went through DRAFT -> PAID like any
   * other, and overloading the status would break the lifecycle transitions that the rest
   * of the money path depends on. It is only settable once the bill is out of DRAFT, so a
   * bill can never be pre-marked as test while it is still being built at the till.
   */
  isTestBill: boolean;
  testMarkedAt: Date | null;
  testMarkedBy: Types.ObjectId | null;
  testReason: string | null;

  /**
   * Money an admin wrote off after payment because it was never actually collected - the
   * customer paid short. Kept apart from `discount`, which is what the cashier gave at the
   * till, so reports can tell a price concession from a correction. Integer minor units.
   *
   * Invariant: `grandTotal = subtotal - discount + tax - writeOff`. Absent (read as 0)
   * on every bill that was never corrected.
   */
  writeOff: number;
  writeOffReason: string | null;
  /** How many admin corrections this bill has had. The compare-and-set key for the next. */
  revision: number;
  revisions: BillRevisionSubdocument[];
  lastEditedAt: Date | null;
  lastEditedBy: Types.ObjectId | null;
  lastEditedByName: string | null;

  createdAt: Date;
  updatedAt: Date;
}

export type BillHydrated = HydratedDocument<BillDocument>;

const billItemSchema = new Schema<BillItemSubdocument>(
  {
    kind: { type: String, enum: Object.values(BillItemKind), default: BillItemKind.PLAY },
    // Not `required`: Mongoose rejects an empty string on a required String, and a product
    // sold over the counter has no child.
    childName: { type: String, default: '', trim: true },
    playPackageId: { type: Schema.Types.ObjectId, ref: 'PlayPackage', default: null },
    // Snapshotted at billing time - historical reports must never recompute using the
    // package's current price, since prices change over time.
    packageName: { type: String, required: true },
    durationMinutes: { type: Number, required: true },
    unitPrice: { type: Number, required: true },
    quantity: { type: Number, required: true, min: 1, default: 1 },
    lineTotal: { type: Number, required: true },
    productId: { type: Schema.Types.ObjectId, ref: 'Product', default: null },
    visitAt: { type: Date, default: null },
    visitMinutes: { type: Number, default: null },
    playSessionId: { type: Schema.Types.ObjectId, ref: 'PlaySession', default: null },
    checkInAt: { type: Date, default: null },
    checkOutAt: { type: Date, default: null },
    billedMinutes: { type: Number, default: null },
    pricingMode: {
      type: String,
      enum: Object.values(SessionPricingMode),
      default: DEFAULT_SESSION_PRICING_MODE,
    },
    graceMinutes: { type: Number, default: 0 },
    tieredPricing: { type: tieredPricingSchema, default: null },
    chosenPlayPackageId: { type: Schema.Types.ObjectId, ref: 'PlayPackage', default: null },
    chosenPackageName: { type: String, default: null },
    chosenLineTotal: { type: Number, default: null },
    // No default: a missing value reads as eligible, so an old line is never changed.
    multiChildDiscountEligible: { type: Boolean },
  },
  { _id: false },
);

const billRevisionSchema = new Schema<BillRevisionSubdocument>(
  {
    revision: { type: Number, required: true },
    editedAt: { type: Date, required: true },
    editedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    editedByName: { type: String, required: true },
    reason: { type: String, required: true },
    changes: {
      type: [
        new Schema<BillRevisionChange>(
          { field: { type: String, required: true }, from: Schema.Types.Mixed, to: Schema.Types.Mixed },
          { _id: false },
        ),
      ],
      default: [],
    },
  },
  { _id: false },
);

const billSchema = new Schema<BillDocument>(
  {
    billNumber: { type: String, default: null },
    status: {
      type: String,
      enum: Object.values(BillStatus),
      default: BillStatus.DRAFT,
    },
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer', default: null },
    parentName: { type: String, default: '' },
    phoneNumber: { type: String, default: '' },
    items: { type: [billItemSchema], default: [] },
    subtotal: { type: Number, required: true, default: 0 },
    discount: { type: Number, required: true, default: 0 },
    discountType: { type: String, enum: Object.values(DiscountType), default: DiscountType.NONE },
    discountValue: { type: Number, default: 0 },
    multiChildDiscount: { type: Number, default: 0 },
    multiChildDiscountPercentage: { type: Number, default: 0 },
    multiChildCount: { type: Number, default: 0 },
    tax: { type: Number, required: true, default: 0 },
    grandTotal: { type: Number, required: true, default: 0 },
    paidAmount: { type: Number, default: 0 },
    balance: { type: Number, default: 0 },
    paymentMethod: { type: String, enum: Object.values(PaymentMethod), default: null },
    cashierId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    cashierName: { type: String, required: true },
    notes: { type: String, default: '' },
    paidAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    cancellationReason: { type: String, default: null },
    refundedAt: { type: Date, default: null },
    refundedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    refundReason: { type: String, default: null },

    paymentRecordedAt: { type: Date, default: null },
    paymentRecordedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    paymentRecordedByName: { type: String, default: null },

    entrySource: { type: String, enum: Object.values(BillEntrySource), default: BillEntrySource.TILL },
    manualEntryReason: { type: String, default: null },
    manualEntryReference: { type: String, default: null },

    isTestBill: { type: Boolean, default: false },
    testMarkedAt: { type: Date, default: null },
    testMarkedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    testReason: { type: String, default: null },

    writeOff: { type: Number, default: 0 },
    writeOffReason: { type: String, default: null },
    revision: { type: Number, default: 0 },
    revisions: { type: [billRevisionSchema], default: [] },
    lastEditedAt: { type: Date, default: null },
    lastEditedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    lastEditedByName: { type: String, default: null },
  },
  { timestamps: true },
);

/**
 * Bill number lookups (receipts, reprints) and uniqueness once assigned at completion.
 *
 * This must be a PARTIAL index, not a sparse one. `billNumber` has `default: null`, so
 * every draft carries the field explicitly - and a sparse index only skips documents
 * where the field is *absent*, not where it is null. Under `sparse: true` every unpaid
 * draft was indexed under the same `null` key, so creating a second draft while another
 * was still unpaid failed with a duplicate-key error. Filtering on `$type: 'string'`
 * indexes only bills that have actually been assigned a number at completion.
 *
 * Existing deployments carry the old index: drop `billNumber_1` once so this definition
 * can be rebuilt, otherwise Mongo keeps the old options and the bug persists.
 */
billSchema.index(
  { billNumber: 1 },
  { unique: true, partialFilterExpression: { billNumber: { $type: 'string' } } },
);
// Dashboard revenue aggregations filter by status + paidAt range.
billSchema.index({ status: 1, paidAt: -1 });
// Cashier performance reports filter by cashier + paidAt range.
billSchema.index({ cashierId: 1, paidAt: -1 });
// Customer's phone number lookup on the bill list/search screen.
// A family's bills, newest first: the customer profile, its visits and its counters.
billSchema.index({ phoneNumber: 1, paidAt: -1 });
// Default bill listing sort/filter by creation date.
billSchema.index({ createdAt: -1 });
// Payment-method breakdown reports.
billSchema.index({ paymentMethod: 1, paidAt: -1 });
// Every dashboard aggregation now filters test bills out before anything else, so the
// flag leads this index rather than trailing the revenue one - almost all bills are
// real, which makes it the cheapest discriminator to apply first.
billSchema.index({ isTestBill: 1, status: 1, paidAt: -1 });
// The bills list's kind filter, and the product delete check.
billSchema.index({ 'items.kind': 1 });
billSchema.index({ 'items.productId': 1 });

export const BillModel = model<BillDocument>('Bill', billSchema);
