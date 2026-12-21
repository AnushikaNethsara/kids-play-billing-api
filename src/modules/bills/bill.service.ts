import { Types } from 'mongoose';
import { billRepository } from './bill.repository';
import { billNumberService } from './billNumber.service';
import { playPackageRepository } from '../play-packages/playPackage.repository';
import { customerService } from '../customers/customer.service';
import { settingsService } from '../settings/settings.service';
import { resolveMinimumBillableMinutes, resolveMultiChildTiers } from '../settings/settings.model';
import { playSessionRepository } from '../play-sessions/playSession.repository';
import { productRepository } from '../products/product.repository';
import {
  resolveChildCount,
  resolveChildNames,
  resolveSessionRate,
  resolveSessionRates,
  type NamedSessionRate,
} from '../play-sessions/playSession.model';
import type { PlaySessionHydrated } from '../play-sessions/playSession.model';
import { PlaySessionStatus } from '../../common/constants/sessionStatus';
import { auditLogService } from '../audit-logs/auditLog.service';
import { AuditAction, AuditEntityType } from '../../common/constants/auditActions';
import { BillStatus, DiscountType } from '../../common/constants/billStatus';
import { SessionPricingMode } from '../../common/constants/pricingModes';
import {
  BillItemKind,
  GROUP_RATE_MINUTES,
  resolveItemKind,
} from '../../common/constants/billItemKind';
import { UserRole } from '../../common/constants/roles';
import {
  AuthorizationError,
  InvalidStateError,
  NotFoundError,
  PaymentError,
  ValidationError,
} from '../../common/errors';
import { InvalidPlayPackageError, InvalidProductError } from './bill.errors';
import {
  calculateBillTotals,
  checkoutTimeOf,
  isDiscountAboveThreshold,
  isMultiChildDiscountEligible,
  multiChildPercentage,
  playChildrenOnItems,
  priceGroupVisit,
  priceSession,
  priceSessionBestOf,
  validateDiscountPermission,
} from './billCalculator';
import type {
  BillDocument,
  BillHydrated,
  BillItemSubdocument,
  BillRevisionChange,
} from './bill.model';
import type {
  BillPublic,
  BillItemPublic,
  CreateBillInput,
  CreateBillItemInput,
  CreateGroupItemInput,
  CreatePlayItemInput,
  CreateProductItemInput,
  CreateBillFromSessionsInput,
  CreateDraftFromSessionsOptions,
  UpdateBillInput,
  CompleteBillInput,
  CancelBillInput,
  RefundBillInput,
  SetTestBillInput,
  CorrectBillInput,
  BillRevisionPublic,
  ListBillsQuery,
} from './bill.types';
import type { AuthenticatedUser } from '../../common/types/express';
import { buildPaginationMeta } from '../../common/utils/pagination';

const MONGO_DUPLICATE_KEY_ERROR_CODE = 11000;

function isDuplicateBillNumberError(error: unknown): boolean {
  const mongoError = error as { code?: number; keyPattern?: Record<string, unknown> };
  return mongoError?.code === MONGO_DUPLICATE_KEY_ERROR_CODE && !!mongoError.keyPattern?.billNumber;
}

function toPublicItem(item: BillItemSubdocument): BillItemPublic {
  // The item's own snapshot, read through the session resolver so an item with a missing
  // or unknown mode reads as PRORATA, and a TIERED_HOURLY item always has its rates.
  const rate = resolveSessionRate({
    unitPrice: item.unitPrice,
    rateDurationMinutes: item.durationMinutes,
    pricingMode: item.pricingMode,
    graceMinutes: item.graceMinutes,
    tieredPricing: item.tieredPricing,
  });
  const { pricingMode } = rate;

  // Reproduced here rather than stored, from inputs that were all snapshotted at billing
  // time, so it is deterministic. Deriving at the boundary means no client ever works out
  // a block or tier split for itself, and `lineTotal` remains the one authority on the money.
  const breakdown =
    pricingMode !== SessionPricingMode.PRORATA && item.billedMinutes !== null
      ? priceSession(rate, item.billedMinutes)
      : null;

  return {
    kind: resolveItemKind(item),
    childName: item.childName ?? '',
    playPackageId: item.playPackageId ? item.playPackageId.toString() : null,
    packageName: item.packageName,
    durationMinutes: item.durationMinutes,
    unitPrice: item.unitPrice,
    quantity: item.quantity,
    lineTotal: item.lineTotal,
    productId: item.productId ? item.productId.toString() : null,
    visitAt: item.visitAt ?? null,
    visitMinutes: item.visitMinutes ?? null,
    playSessionId: item.playSessionId ? item.playSessionId.toString() : null,
    checkInAt: item.checkInAt ?? null,
    checkOutAt: item.checkOutAt ?? null,
    billedMinutes: item.billedMinutes ?? null,
    pricingMode,
    graceMinutes: item.graceMinutes ?? 0,
    tieredPricing: rate.tieredPricing,
    blocksCharged: breakdown?.blocksCharged ?? null,
    blockSubtotal: breakdown?.blockSubtotal ?? null,
    overageMinutes: breakdown?.overageMinutes ?? null,
    overageAmount: breakdown?.overageAmount ?? null,
    graceApplied: breakdown?.graceApplied ?? null,
    hourLines: pricingMode === SessionPricingMode.TIERED_HOURLY ? (breakdown?.hourLines ?? null) : null,
    overtime: breakdown?.overtime ?? null,
    rawTotal: pricingMode === SessionPricingMode.TIERED_HOURLY ? (breakdown?.rawTotal ?? null) : null,
    roundingAdjustment:
      pricingMode === SessionPricingMode.TIERED_HOURLY ? (breakdown?.roundingAdjustment ?? null) : null,
    chosenPlayPackageId: item.chosenPlayPackageId ? item.chosenPlayPackageId.toString() : null,
    chosenPackageName: item.chosenPackageName ?? null,
    chosenLineTotal: item.chosenLineTotal ?? null,
    multiChildDiscountEligible: isMultiChildDiscountEligible(item),
  };
}

export function toPublicBill(bill: BillHydrated): BillPublic {
  return {
    id: bill.id,
    billNumber: bill.billNumber,
    status: bill.status,
    customerId: bill.customerId ? bill.customerId.toString() : null,
    parentName: bill.parentName,
    phoneNumber: bill.phoneNumber,
    items: bill.items.map(toPublicItem),
    subtotal: bill.subtotal,
    discount: bill.discount,
    discountType: bill.discountType,
    discountValue: bill.discountValue,
    multiChildDiscount: bill.multiChildDiscount ?? 0,
    multiChildDiscountPercentage: bill.multiChildDiscountPercentage ?? 0,
    multiChildCount: bill.multiChildCount ?? 0,
    tax: bill.tax,
    grandTotal: bill.grandTotal,
    paidAmount: bill.paidAmount,
    balance: bill.balance,
    paymentMethod: bill.paymentMethod,
    cashierId: bill.cashierId.toString(),
    cashierName: bill.cashierName,
    notes: bill.notes,
    paidAt: bill.paidAt,
    cancelledAt: bill.cancelledAt,
    cancelledBy: bill.cancelledBy ? bill.cancelledBy.toString() : null,
    cancellationReason: bill.cancellationReason,
    refundedAt: bill.refundedAt,
    refundedBy: bill.refundedBy ? bill.refundedBy.toString() : null,
    refundReason: bill.refundReason,
    paymentRecordedAt: bill.paymentRecordedAt ?? null,
    paymentRecordedBy: bill.paymentRecordedBy ? bill.paymentRecordedBy.toString() : null,
    paymentRecordedByName: bill.paymentRecordedByName ?? null,
    entrySource: bill.entrySource ?? 'TILL',
    manualEntryReason: bill.manualEntryReason ?? null,
    manualEntryReference: bill.manualEntryReference ?? null,
    // Bills predating the flag have no such field, so this normalises to false rather
    // than leaking undefined out through the API.
    isTestBill: bill.isTestBill ?? false,
    testMarkedAt: bill.testMarkedAt ?? null,
    testMarkedBy: bill.testMarkedBy ? bill.testMarkedBy.toString() : null,
    testReason: bill.testReason ?? null,
    // A bill never corrected has none of these fields.
    writeOff: bill.writeOff ?? 0,
    writeOffReason: bill.writeOffReason ?? null,
    revision: bill.revision ?? 0,
    lastEditedAt: bill.lastEditedAt ?? null,
    lastEditedByName: bill.lastEditedByName ?? null,
    createdAt: bill.createdAt,
    updatedAt: bill.updatedAt,
  };
}

/**
 * Puts claimed sessions back to ACTIVE after a checkout fails part-way through. The
 * children are still in the play area, so a half-finished checkout must never leave a
 * ticket unbillable.
 */
/**
 * How far ahead of the server clock a device-supplied check-out time may be. Matches the
 * tolerance applied to check-in times, so a till with mild drift bills consistently at
 * both ends of a visit.
 */
const MAX_CLOCK_SKEW_MS = 10 * 60_000;

function resolveCheckOutAt(supplied: string | undefined, now: Date): Date {
  if (!supplied) return now;

  const checkOutAt = new Date(supplied);
  if (Number.isNaN(checkOutAt.getTime())) {
    throw new ValidationError('Check-out time is not a valid date');
  }
  if (checkOutAt.getTime() - now.getTime() > MAX_CLOCK_SKEW_MS) {
    throw new ValidationError('Check-out time is in the future - please check the device clock');
  }

  return checkOutAt;
}

/** The fields every non-session line leaves empty, spelled out once. */
const NO_SESSION = {
  playSessionId: null,
  checkInAt: null,
  checkOutAt: null,
  billedMinutes: null,
  // Hard-coded rather than read off anything. A line that is not a timed session has no
  // elapsed time to price, so no block or tier rule can ever apply to it.
  pricingMode: SessionPricingMode.PRORATA,
  graceMinutes: 0,
  tieredPricing: null,
  // Best price compares timed rates only, so it never touches a line like this.
  chosenPlayPackageId: null,
  chosenPackageName: null,
  chosenLineTotal: null,
} as const;

/**
 * How old a cashier's group visit time may be. A cashier rings a group up at the till, so
 * the visit is today; the slack is for a device that took the bill offline and synced it
 * later. Anything older is an admin back-entering a visit, which only an admin may do.
 */
const CASHIER_GROUP_VISIT_MAX_AGE_MS = 24 * 60 * 60_000;

function resolveVisitAt(supplied: string | undefined, actor: AuthenticatedUser, now: Date): Date {
  if (!supplied) return now;

  const visitAt = new Date(supplied);
  if (Number.isNaN(visitAt.getTime())) {
    throw new ValidationError('Visit time is not a valid date');
  }
  if (visitAt.getTime() - now.getTime() > MAX_CLOCK_SKEW_MS) {
    throw new ValidationError('Visit time cannot be in the future');
  }
  if (actor.role !== UserRole.ADMIN && now.getTime() - visitAt.getTime() > CASHIER_GROUP_VISIT_MAX_AGE_MS) {
    throw new AuthorizationError('Only an admin can record a group visit from an earlier day');
  }
  return visitAt;
}

async function buildItemSnapshots(
  items: CreateBillItemInput[] | undefined,
  actor: AuthenticatedUser,
): Promise<BillItemSubdocument[]> {
  if (!items || items.length === 0) {
    throw new ValidationError('At least one bill item is required');
  }

  const now = new Date();
  const snapshots: BillItemSubdocument[] = [];

  for (const item of items) {
    // Validation fills a missing kind in as PLAY, but a direct service call may not have.
    const kind = resolveItemKind(item as { kind?: string });

    if (kind === BillItemKind.GROUP) {
      const group = item as CreateGroupItemInput;
      snapshots.push({
        kind,
        childName: '',
        playPackageId: null,
        packageName: group.groupName,
        // The rate is per child per hour, so this is the rate denominator, exactly as it
        // is on a session line. The time charged for is `visitMinutes`.
        durationMinutes: GROUP_RATE_MINUTES,
        unitPrice: group.ratePerChildPerHour,
        quantity: group.headcount,
        lineTotal: priceGroupVisit({
          ratePerChildPerHour: group.ratePerChildPerHour,
          headcount: group.headcount,
          visitMinutes: group.visitMinutes,
        }),
        productId: null,
        visitAt: resolveVisitAt(group.visitAt, actor, now),
        visitMinutes: group.visitMinutes,
        ...NO_SESSION,
      });
      continue;
    }

    if (kind === BillItemKind.PRODUCT) {
      const line = item as CreateProductItemInput;
      const product = await productRepository.findById(line.productId);
      if (!product) {
        throw new InvalidProductError('The selected product does not exist');
      }
      if (!product.isActive) {
        throw new InvalidProductError(`${product.name} is not currently available`);
      }
      if (!Number.isInteger(line.quantity) || line.quantity < 1) {
        throw new ValidationError('Quantity must be at least 1');
      }

      snapshots.push({
        kind,
        childName: '',
        playPackageId: null,
        packageName: product.name,
        durationMinutes: 0,
        unitPrice: product.price,
        quantity: line.quantity,
        lineTotal: product.price * line.quantity,
        productId: product._id,
        visitAt: null,
        visitMinutes: null,
        ...NO_SESSION,
      });
      continue;
    }

    const play = item as CreatePlayItemInput;
    const pkg = await playPackageRepository.findById(play.playPackageId);
    if (!pkg) {
      throw new InvalidPlayPackageError('The selected play package does not exist');
    }
    if (!pkg.isActive) {
      throw new InvalidPlayPackageError('The selected play package is not currently available');
    }

    const quantity = play.quantity ?? 1;
    if (quantity < 1) {
      throw new ValidationError('Quantity must be at least 1');
    }

    snapshots.push({
      kind: BillItemKind.PLAY,
      childName: play.childName,
      playPackageId: pkg._id,
      packageName: pkg.name,
      durationMinutes: pkg.durationMinutes,
      unitPrice: pkg.price,
      quantity,
      lineTotal: pkg.price * quantity,
      productId: null,
      visitAt: null,
      visitMinutes: null,
      // Flat-price path: no session backs these items, and if an admin has since switched
      // this package to block pricing, that must not follow the line here.
      ...NO_SESSION,
      // After NO_SESSION, which knows nothing of the package. Snapshotted like the price.
      multiChildDiscountEligible: isMultiChildDiscountEligible(pkg),
    });
  }

  return snapshots;
}

/**
 * A group rate is typed in freely by whoever rings the bill up, so every one is recorded -
 * it is the one price on a bill that no admin set in advance.
 */
async function auditGroupRates(
  bill: BillHydrated,
  items: BillItemSubdocument[],
  actor: AuthenticatedUser,
): Promise<void> {
  const groups = items.filter((item) => resolveItemKind(item) === BillItemKind.GROUP);
  if (groups.length === 0) return;

  await auditLogService.record({
    userId: actor.id,
    userName: actor.name,
    action: AuditAction.BILL_GROUP_RATE_ENTERED,
    entityType: AuditEntityType.BILL,
    entityId: bill.id,
    metadata: {
      role: actor.role,
      groups: groups.map((item) => ({
        groupName: item.packageName,
        headcount: item.quantity,
        ratePerChildPerHour: item.unitPrice,
        visitMinutes: item.visitMinutes,
        visitAt: item.visitAt,
        lineTotal: item.lineTotal,
      })),
    },
  });
}

/**
 * The PRODUCT lines for whatever was sold onto a session while the child played, each at
 * the price snapshotted when it was added, and named for the child it was for.
 */
function extrasToItems(session: PlaySessionHydrated): BillItemSubdocument[] {
  return (session.extras ?? []).map((extra) => ({
    kind: BillItemKind.PRODUCT,
    childName: session.childName,
    playPackageId: null,
    packageName: extra.productName,
    durationMinutes: 0,
    unitPrice: extra.unitPrice,
    quantity: extra.quantity,
    lineTotal: extra.unitPrice * extra.quantity,
    productId: extra.productId,
    visitAt: null,
    visitMinutes: null,
    ...NO_SESSION,
  }));
}

async function releaseClaimedSessions(sessions: PlaySessionHydrated[]): Promise<void> {
  for (const session of sessions) {
    try {
      await playSessionRepository.reopen(session._id);
    } catch {
      // A failed rollback must not mask the original error that triggered it. The
      // session is recoverable from the admin console either way.
    }
  }
}

/**
 * Prices a draft: the automatic multi-child discount from the current tiers, then the
 * cashier's discount on what is left, then tax. The cashier cap is checked against the
 * manual discount alone - it limits what a cashier gives, and the automatic discount is the
 * business's own rule, never the cashier's. The percentage is returned so the draft can
 * snapshot it: completion reuses it, so a tier edited mid-checkout changes nothing.
 */
function priceDraft(
  items: BillItemSubdocument[],
  discountType: DiscountType,
  discountValue: number,
  actor: AuthenticatedUser,
  settings: Awaited<ReturnType<typeof settingsService.getRaw>>,
) {
  const multiChildCount = playChildrenOnItems(items);
  const percentage = multiChildPercentage(resolveMultiChildTiers(settings), multiChildCount);

  const beforeManual = calculateBillTotals({
    items,
    discountType: DiscountType.NONE,
    discountValue: 0,
    taxEnabled: false,
    taxPercentage: 0,
    multiChildPercentage: percentage,
  });

  validateDiscountPermission({
    role: actor.role,
    subtotal: beforeManual.subtotal - beforeManual.multiChildDiscount,
    discountType,
    discountValue,
    maximumCashierDiscountPercentage: settings.maximumCashierDiscountPercentage,
  });

  const totals = calculateBillTotals({
    items,
    discountType,
    discountValue,
    taxEnabled: settings.taxEnabled,
    taxPercentage: settings.taxPercentage,
    multiChildPercentage: percentage,
  });

  return {
    totals,
    multiChild: {
      multiChildDiscount: totals.multiChildDiscount,
      // Snapshotted only when it applied, so a bill with too few children reads as none.
      multiChildDiscountPercentage: totals.multiChildDiscount > 0 ? percentage : 0,
      multiChildCount: totals.multiChildDiscount > 0 ? multiChildCount : 0,
    },
  };
}

export const billService = {
  async createDraft(input: CreateBillInput, actor: AuthenticatedUser): Promise<BillPublic> {
    const settings = await settingsService.getRaw();
    const items = await buildItemSnapshots(input.items, actor);

    const discountType = input.discount?.type ?? DiscountType.NONE;
    const discountValue = input.discount?.value ?? 0;

    const { totals, multiChild } = priceDraft(items, discountType, discountValue, actor, settings);

    const bill = await billRepository.create({
      status: BillStatus.DRAFT,
      customerId: input.customer?.customerId ? new Types.ObjectId(input.customer.customerId) : null,
      parentName: input.customer?.parentName ?? '',
      phoneNumber: input.customer?.phoneNumber ?? '',
      items,
      subtotal: totals.subtotal,
      discount: totals.discount,
      discountType,
      discountValue,
      ...multiChild,
      tax: totals.tax,
      grandTotal: totals.grandTotal,
      paymentMethod: input.paymentMethod ?? null,
      // The cashier is always taken from the authenticated session - any cashier
      // identifier sent by the client is ignored to prevent bills being attributed
      // to someone other than the person who is actually operating the till.
      cashierId: new Types.ObjectId(actor.id),
      cashierName: actor.name,
      notes: input.notes ?? '',
    });

    await auditGroupRates(bill, items, actor);

    return toPublicBill(bill);
  },

  /**
   * Checkout: turns scanned tickets into a DRAFT bill priced on time actually spent.
   *
   * Sessions are the contended resource here - two cashiers could scan the same slip at
   * once - so they are claimed atomically first, before anything else is built. Once the
   * draft exists, the rest of the money path (complete/cancel/refund/receipts) is the
   * ordinary one; nothing downstream knows or cares that this bill came from sessions.
   */
  async createDraftFromSessions(
    input: CreateBillFromSessionsInput,
    actor: AuthenticatedUser,
    options: CreateDraftFromSessionsOptions = {},
  ): Promise<BillPublic> {
    const ticketCodes = [...new Set(input.ticketCodes)];
    if (ticketCodes.length === 0) {
      throw new ValidationError('At least one ticket is required to check out');
    }

    const settings = await settingsService.getRaw();
    const minimumBillableMinutes = resolveMinimumBillableMinutes(settings);
    const now = new Date();
    const checkOutAt = resolveCheckOutAt(input.checkOutAt, now);

    const claimed: PlaySessionHydrated[] = [];
    // Which rate each claimed ticket was charged under, and what its chosen package
    // would have cost - read back when its bill line is built.
    const charged = new Map<string, { rate: NamedSessionRate; switched: boolean; chosenLineTotal: number }>();

    // Every ticket is read and checked before any is claimed, because best price needs the
    // bill's family-discount percentage, and that depends on every child on the bill.
    const sessions: { ticketCode: string; session: PlaySessionHydrated }[] = [];
    for (const ticketCode of ticketCodes) {
      const session = await playSessionRepository.findByTicketCode(ticketCode);
      if (!session) {
        throw new NotFoundError(`No ticket found for code ${ticketCode}`);
      }
      if (session.status === PlaySessionStatus.VOIDED) {
        throw new InvalidStateError(`Ticket ${ticketCode} was voided and cannot be checked out`);
      }
      if (session.status !== PlaySessionStatus.ACTIVE) {
        throw new InvalidStateError(`Ticket ${ticketCode} has already been checked out`);
      }
      if (checkOutAt.getTime() <= session.checkInAt.getTime()) {
        throw new ValidationError(
          `Check-out time must be after the check-in time for ticket ${ticketCode}`,
        );
      }
      sessions.push({ ticketCode, session });
    }

    // The family-discount percentage this bill will get. Every child counts, whichever
    // package they end up charged under, so it is fixed before any rate is picked - the
    // same count `priceDraft` makes from the finished lines (one per child on each ticket).
    const billPercentage = multiChildPercentage(
      resolveMultiChildTiers(settings),
      sessions.reduce((count, { session }) => count + resolveChildCount(session), 0),
    );

    try {
      for (const { ticketCode, session } of sessions) {
        // The same call the live quote makes, so what the cashier was shown a moment ago
        // and what is actually billed cannot come from two different implementations.
        // Best price: the cheapest of the chosen package and the comparable packages
        // frozen onto the ticket at check-in, after the family discount; just the chosen
        // one when there are none.
        const { billedMinutes, breakdown, index, rate, chosenLineTotal } = priceSessionBestOf({
          checkInAt: session.checkInAt,
          checkOutAt,
          rates: resolveSessionRates(session),
          minimumBillableMinutes,
          multiChildPercentage: billPercentage,
        });
        const switched = index !== 0;

        // Compare-and-set on ACTIVE: the loser of a race gets null and we roll back.
        // A family ticket is one child's price times the headcount, frozen here in the
        // same write that claims it.
        const claimedSession = await playSessionRepository.claimIfActive(ticketCode, {
          checkOutAt,
          billedMinutes,
          chargedAmount: breakdown.lineTotal * resolveChildCount(session),
          chargedPlayPackageId: switched ? rate.playPackageId : null,
          chargedPackageName: switched ? rate.packageName : null,
          checkOutCashierId: new Types.ObjectId(actor.id),
          checkOutCashierName: actor.name,
        });

        if (!claimedSession) {
          throw new InvalidStateError(`Ticket ${ticketCode} has already been checked out`);
        }

        claimed.push(claimedSession);
        charged.set(claimedSession.id, { rate, switched, chosenLineTotal });
      }

      const items = claimed.flatMap<BillItemSubdocument>((session) => {
        // Always set by the loop above; the fallback is the chosen rate, as before.
        const { rate, switched, chosenLineTotal } = charged.get(session.id) ?? {
          rate: resolveSessionRates(session)[0],
          switched: false,
          chosenLineTotal: 0,
        };
        const playLine: BillItemSubdocument = {
          kind: BillItemKind.PLAY,
          childName: session.childName,
          // The package charged, which is what the receipt prints. Under best price that
          // may not be the one chosen at check-in; the choice is kept below, admin-only.
          playPackageId: rate.playPackageId,
          packageName: rate.packageName,
          // The rate as snapshotted at check-in, never re-read from PlayPackage.
          durationMinutes: rate.rateDurationMinutes,
          unitPrice: rate.unitPrice,
          // The children on the ticket. Still not a multiplier of unitPrice: a timed
          // line's total is lineTotal, never unitPrice x quantity.
          quantity: resolveChildCount(session),
          // Frozen on the session by the claim above, in the same atomic write as
          // billedMinutes - so the bill and the session can never disagree about the amount.
          lineTotal: session.chargedAmount ?? 0,
          pricingMode: rate.pricingMode,
          graceMinutes: rate.graceMinutes,
          tieredPricing: rate.tieredPricing,
          chosenPlayPackageId: switched ? session.playPackageId : null,
          chosenPackageName: switched ? session.packageName : null,
          chosenLineTotal: switched ? chosenLineTotal : null,
          // The package charged decides, exactly as it decides the name on the receipt.
          multiChildDiscountEligible: rate.multiChildDiscountEligible,
          productId: null,
          visitAt: null,
          visitMinutes: null,
          playSessionId: session._id,
          checkInAt: session.checkInAt,
          checkOutAt: session.checkOutAt,
          billedMinutes: session.billedMinutes,
        };
        // Socks and the like sold while the child played are charged now, on the same
        // bill, directly after the child's own line.
        return [playLine, ...extrasToItems(session)];
      });

      const discountType = input.discount?.type ?? DiscountType.NONE;
      const discountValue = input.discount?.value ?? 0;

      const { totals, multiChild } = priceDraft(items, discountType, discountValue, actor, settings);

      // Customer details come from the request when supplied, otherwise from whatever
      // was captured at check-in on the first ticket.
      const fallback = claimed[0];
      const customerId = input.customer?.customerId
        ? new Types.ObjectId(input.customer.customerId)
        : fallback.customerId;

      const bill = await billRepository.create({
        status: BillStatus.DRAFT,
        customerId,
        parentName: input.customer?.parentName ?? fallback.parentName,
        phoneNumber: input.customer?.phoneNumber ?? fallback.phoneNumber,
        items,
        subtotal: totals.subtotal,
        discount: totals.discount,
        discountType,
        discountValue,
        ...multiChild,
        tax: totals.tax,
        grandTotal: totals.grandTotal,
        paymentMethod: input.paymentMethod ?? null,
        cashierId: new Types.ObjectId(actor.id),
        cashierName: actor.name,
        notes: input.notes ?? '',
      });

      for (const session of claimed) {
        await playSessionRepository.setBillId(session._id, bill._id);
      }

      // An admin supplying an explicit exit time is closing a ticket someone abandoned,
      // not ringing up a customer at the till. That is a bill created without the parent
      // present, so it belongs in the audit trail distinctly from a normal checkout.
      if (actor.role === UserRole.ADMIN && input.checkOutAt && !options.manualEntry) {
        await auditLogService.record({
          userId: actor.id,
          userName: actor.name,
          action: AuditAction.SESSION_FORCE_CLOSED,
          entityType: AuditEntityType.BILL,
          entityId: bill.id,
          metadata: {
            ticketCodes,
            checkOutAt: checkOutAt.toISOString(),
            grandTotal: totals.grandTotal,
            children: claimed.flatMap((session) => resolveChildNames(session)),
          },
        });
      }

      return toPublicBill(bill);
    } catch (err) {
      await releaseClaimedSessions(claimed);
      throw err;
    }
  },

  async updateDraft(id: string, input: UpdateBillInput, actor: AuthenticatedUser): Promise<BillPublic> {
    const bill = await this.getById(id);

    if (bill.status !== BillStatus.DRAFT) {
      throw new InvalidStateError('Only draft bills can be updated');
    }

    if (actor.role === UserRole.CASHIER && bill.cashierId.toString() !== actor.id) {
      throw new AuthorizationError('Cashiers may only update their own draft bills');
    }

    const settings = await settingsService.getRaw();

    if (input.customer) {
      if (input.customer.customerId !== undefined) {
        bill.customerId = input.customer.customerId ? new Types.ObjectId(input.customer.customerId) : null;
      }
      if (input.customer.parentName !== undefined) bill.parentName = input.customer.parentName;
      if (input.customer.phoneNumber !== undefined) bill.phoneNumber = input.customer.phoneNumber;
    }
    if (input.paymentMethod !== undefined) bill.paymentMethod = input.paymentMethod;
    if (input.notes !== undefined) bill.notes = input.notes;

    if (input.items) {
      if (bill.items.some((item) => item.playSessionId)) {
        // Replacing the lines would drop the session lines and strand their claimed
        // tickets: closed, but billed by nothing. Cancel the checkout instead.
        throw new InvalidStateError(
          'The lines of a checkout cannot be replaced - cancel it and check out again',
        );
      }
      bill.items = await buildItemSnapshots(input.items, actor);
    }

    const discountType = input.discount?.type ?? bill.discountType;
    const discountValue = input.discount?.value ?? bill.discountValue;

    const { totals, multiChild } = priceDraft(bill.items, discountType, discountValue, actor, settings);

    bill.discountType = discountType;
    bill.discountValue = discountValue;
    bill.subtotal = totals.subtotal;
    bill.discount = totals.discount;
    bill.multiChildDiscount = multiChild.multiChildDiscount;
    bill.multiChildDiscountPercentage = multiChild.multiChildDiscountPercentage;
    bill.multiChildCount = multiChild.multiChildCount;
    bill.tax = totals.tax;
    bill.grandTotal = totals.grandTotal;

    await bill.save();

    if (input.items) await auditGroupRates(bill, bill.items, actor);

    return toPublicBill(bill);
  },

  async getById(id: string): Promise<BillHydrated> {
    const bill = await billRepository.findById(id);
    if (!bill) throw new NotFoundError('Bill not found');
    return bill;
  },

  async getPublicById(id: string): Promise<BillPublic> {
    return toPublicBill(await this.getById(id));
  },

  async getByBillNumber(billNumber: string): Promise<BillPublic> {
    const bill = await billRepository.findByBillNumber(billNumber);
    if (!bill) throw new NotFoundError('Bill not found');
    return toPublicBill(bill);
  },

  async list(query: ListBillsQuery) {
    const { bills, total } = await billRepository.list(query);
    return {
      bills: bills.map(toPublicBill),
      meta: buildPaginationMeta({ page: query.page, limit: query.limit }, total),
    };
  },

  /**
   * The core financial write. Recomputes totals from the bill's own stored item
   * snapshots and current settings rather than trusting anything the caller sends,
   * then atomically transitions DRAFT -> PAID so this can never run twice for the
   * same bill even under concurrent retries.
   */
  async completeBill(
    id: string,
    input: CompleteBillInput,
    actor: AuthenticatedUser,
  ): Promise<BillPublic> {
    const bill = await this.getById(id);

    if (bill.status !== BillStatus.DRAFT) {
      throw new InvalidStateError('Only draft bills can be completed');
    }

    const settings = await settingsService.getRaw();

    const totals = calculateBillTotals({
      items: bill.items,
      discountType: bill.discountType,
      discountValue: bill.discountValue,
      taxEnabled: settings.taxEnabled,
      taxPercentage: settings.taxPercentage,
      // The rule as snapshotted on the draft, never the current tiers.
      multiChildPercentage: bill.multiChildDiscountPercentage ?? 0,
    });

    const paidAmount = input.paidAmount ?? totals.grandTotal;
    if (paidAmount < totals.grandTotal) {
      throw new PaymentError('Paid amount is less than the grand total');
    }
    const balance = paidAmount - totals.grandTotal;

    // Recovering a checkout abandoned at the till: the payment is dated to the checkout,
    // so the bill number and the day the revenue counts on are the day it really happened.
    // Admin-only, and the time is derived from the bill - never supplied - so this cannot
    // be used to move a payment to an arbitrary day. Clamped to now because a session's
    // checkOutAt is the till's clock, which may run slightly ahead of the server's.
    const recordedAt = new Date();
    const backdated = input.backdateToCheckout === true;
    if (backdated && actor.role !== UserRole.ADMIN) {
      throw new AuthorizationError('Only an admin can date a payment to the checkout time');
    }
    const paidAt = backdated
      ? new Date(Math.min(checkoutTimeOf(bill).getTime(), recordedAt.getTime()))
      : recordedAt;

    const update = {
      status: BillStatus.PAID,
      subtotal: totals.subtotal,
      discount: totals.discount,
      multiChildDiscount: totals.multiChildDiscount,
      tax: totals.tax,
      grandTotal: totals.grandTotal,
      paidAmount,
      balance,
      paymentMethod: input.paymentMethod,
      paidAt,
      ...(backdated
        ? {
            paymentRecordedAt: recordedAt,
            paymentRecordedBy: new Types.ObjectId(actor.id),
            paymentRecordedByName: actor.name,
          }
        : {}),
    };

    let updated: BillHydrated | null;
    try {
      updated = await billRepository.completeIfDraft(id, {
        ...update,
        billNumber: await billNumberService.generate(settings.timezone, paidAt),
      });
    } catch (error) {
      // Two backdated payments racing onto the same second can both pass the generator's
      // free-number check; the unique index rejects the loser. One fresh number settles it.
      if (!isDuplicateBillNumberError(error)) throw error;
      updated = await billRepository.completeIfDraft(id, {
        ...update,
        billNumber: await billNumberService.generate(settings.timezone, paidAt),
      });
    }

    if (!updated) {
      throw new InvalidStateError('Bill is no longer in draft status - it may have already been completed');
    }

    // The manual discount alone: the automatic multi-child discount is the business's rule.
    if (
      isDiscountAboveThreshold(
        totals.subtotal - totals.multiChildDiscount,
        bill.discountType,
        bill.discountValue,
        settings.maximumCashierDiscountPercentage,
      )
    ) {
      await auditLogService.record({
        userId: actor.id,
        userName: actor.name,
        action: AuditAction.BILL_DISCOUNT_ABOVE_THRESHOLD,
        entityType: AuditEntityType.BILL,
        entityId: updated.id,
        metadata: {
          discountType: bill.discountType,
          discountValue: bill.discountValue,
          subtotal: totals.subtotal,
          discount: totals.manualDiscount,
          multiChildDiscount: totals.multiChildDiscount,
          thresholdPercentage: settings.maximumCashierDiscountPercentage,
        },
      });
    }

    // A draft paid by someone other than the cashier who created it is the recovery path
    // for a checkout abandoned at the till (an admin recording a payment that was taken
    // but never confirmed). The bill keeps its original cashier; this records who
    // actually took the money into the system, and when the draft was really made. A
    // backdated payment is always audited, even when the admin was the bill's cashier.
    if (bill.cashierId.toString() !== actor.id || backdated) {
      await auditLogService.record({
        userId: actor.id,
        userName: actor.name,
        action: AuditAction.BILL_PAYMENT_RECORDED_BY_OTHER,
        entityType: AuditEntityType.BILL,
        entityId: updated.id,
        metadata: {
          originalCashierId: bill.cashierId.toString(),
          originalCashierName: bill.cashierName,
          draftCreatedAt: bill.createdAt,
          paymentMethod: input.paymentMethod,
          paidAmount,
          grandTotal: totals.grandTotal,
          paidAt,
          backdatedToCheckout: backdated,
          paymentRecordedAt: recordedAt,
        },
      });
    }

    if (updated.customerId || updated.phoneNumber) {
      const customerId = await customerService.ensureCustomer({
        id: updated.customerId ? updated.customerId.toString() : undefined,
        parentName: updated.parentName || undefined,
        phoneNumber: updated.phoneNumber || undefined,
      });
      if (customerId) {
        // Linked here, at payment, because a cashier rarely picks a customer by hand: the
        // phone number typed at the till is what ties most bills - and the tickets they
        // paid for - to a family.
        if (!updated.customerId) {
          await billRepository.setCustomerIdIfUnset(updated._id, customerId);
          updated.customerId = new Types.ObjectId(customerId);
        }
        await playSessionRepository.setCustomerIdByBillId(updated._id, customerId);
        await customerService.recomputeStats(customerId);
      }
    }

    return toPublicBill(updated);
  },

  async cancelBill(id: string, input: CancelBillInput, actor: AuthenticatedUser): Promise<BillPublic> {
    const bill = await this.getById(id);

    let allowedStatuses: BillStatus[];
    if (actor.role === UserRole.CASHIER) {
      if (bill.cashierId.toString() !== actor.id) {
        throw new AuthorizationError('Cashiers may only cancel their own bills');
      }
      allowedStatuses = [BillStatus.DRAFT];
    } else {
      allowedStatuses = [BillStatus.DRAFT, BillStatus.PAID];
    }

    if (!allowedStatuses.includes(bill.status)) {
      throw new InvalidStateError('This bill cannot be cancelled from its current status');
    }

    const before = toPublicBill(bill);

    const updated = await billRepository.transitionIfStatusIn(id, allowedStatuses, {
      status: BillStatus.CANCELLED,
      cancelledAt: new Date(),
      cancelledBy: new Types.ObjectId(actor.id),
      cancellationReason: input.reason,
    });

    if (!updated) {
      throw new InvalidStateError('This bill cannot be cancelled from its current status');
    }

    // Reopen any sessions this bill claimed: cancelling a checkout means the cashier
    // scanned the wrong ticket or the family is staying longer, so the children are
    // still playing and their tickets must become billable again. A refund deliberately
    // does not do this - there, the visit really did happen and has been paid for.
    const sessions = await playSessionRepository.findByBillId(updated.id);
    for (const session of sessions) {
      await playSessionRepository.reopen(session._id);
    }

    // A paid bill counted towards the family's visits and spend; cancelling it must take
    // that back. A draft never reached them, so there is nothing to correct.
    if (updated.paidAt) await customerService.recomputeStatsForBill(updated);

    await auditLogService.record({
      userId: actor.id,
      userName: actor.name,
      action: AuditAction.BILL_CANCELLED,
      entityType: AuditEntityType.BILL,
      entityId: updated.id,
      before,
      after: toPublicBill(updated),
      metadata: {
        reason: input.reason,
        reopenedSessionTicketCodes: sessions.map((session) => session.ticketCode),
      },
    });

    return toPublicBill(updated);
  },

  async refundBill(id: string, input: RefundBillInput, actor: AuthenticatedUser): Promise<BillPublic> {
    const bill = await this.getById(id);

    if (bill.status !== BillStatus.PAID) {
      throw new InvalidStateError('Only paid bills can be refunded');
    }

    const before = toPublicBill(bill);

    const updated = await billRepository.transitionIfStatusIn(id, [BillStatus.PAID], {
      status: BillStatus.REFUNDED,
      refundedAt: new Date(),
      refundedBy: new Types.ObjectId(actor.id),
      refundReason: input.reason,
    });

    if (!updated) {
      throw new InvalidStateError('Only paid bills can be refunded, or this bill was already refunded');
    }

    // Still a visit - the family came and played - but no longer money they spent.
    await customerService.recomputeStatsForBill(updated);

    await auditLogService.record({
      userId: actor.id,
      userName: actor.name,
      action: AuditAction.BILL_REFUNDED,
      entityType: AuditEntityType.BILL,
      entityId: updated.id,
      before,
      after: toPublicBill(updated),
      metadata: { reason: input.reason },
    });

    return toPublicBill(updated);
  },

  /**
   * Flags a bill as a test - a training run, a printer check, a demo - so that every
   * revenue figure ignores it. Admin-only, enforced on the route.
   *
   * A bill may only be flagged once it has been checked out. While it is still a DRAFT
   * the transaction is live: the children may still be in the play area, the money has
   * not been taken, and the totals can still change. Allowing the flag then would mean a
   * real sale could be pre-marked as a test before anyone could see what it became. Once
   * the bill has left DRAFT - paid, cancelled or refunded - it is a finished record, and
   * marking it is a correction to reporting rather than a change to a live transaction.
   *
   * Nothing about the money on the bill is touched: the totals, the bill number and the
   * receipt all stay exactly as they were, so the bill remains auditable as what actually
   * happened. Only the aggregations change their mind about it.
   */
  async setTestFlag(
    id: string,
    input: SetTestBillInput,
    actor: AuthenticatedUser,
  ): Promise<BillPublic> {
    const bill = await this.getById(id);

    if (bill.status === BillStatus.DRAFT) {
      throw new InvalidStateError(
        'A bill can only be marked as a test bill after it has been checked out - this one is still an open draft',
      );
    }

    const isTestBill = input.isTestBill;

    // Idempotent: re-sending the state a bill is already in is a no-op rather than a
    // second customer-stat adjustment, which would double-count the correction.
    if ((bill.isTestBill ?? false) === isTestBill) {
      return toPublicBill(bill);
    }

    const before = toPublicBill(bill);

    const updated = await billRepository.setTestFlagIfSettled(id, {
      isTestBill,
      testMarkedAt: isTestBill ? new Date() : null,
      testMarkedBy: isTestBill ? new Types.ObjectId(actor.id) : null,
      testReason: isTestBill ? (input.reason ?? null) : null,
    });

    if (!updated) {
      throw new InvalidStateError(
        'A bill can only be marked as a test bill after it has been checked out - this one is still an open draft',
      );
    }

    // The session metrics read PlaySessionModel directly, so the flag has to reach the
    // sessions too or a test checkout would still count towards play hours and occupancy.
    const sessionsUpdated = await playSessionRepository.setTestFlagByBillId(updated.id, isTestBill);

    // A test bill is not a visit and not spend, so the family's figures are rebuilt
    // without it - or with it again, when the flag is taken off.
    if (updated.paidAt) await customerService.recomputeStatsForBill(updated);

    await auditLogService.record({
      userId: actor.id,
      userName: actor.name,
      action: isTestBill ? AuditAction.BILL_MARKED_AS_TEST : AuditAction.BILL_UNMARKED_AS_TEST,
      entityType: AuditEntityType.BILL,
      entityId: updated.id,
      before,
      after: toPublicBill(updated),
      metadata: {
        reason: input.reason ?? null,
        grandTotal: updated.grandTotal,
        billStatus: updated.status,
        sessionsUpdated,
        customerStatsAdjusted: Boolean(updated.paidAt && (updated.customerId || updated.phoneNumber)),
      },
    });

    return toPublicBill(updated);
  },

  /**
   * An admin correcting a PAID bill whose printed amount was not what was really collected
   * (the customer paid short), or whose payment method, customer or notes were recorded
   * wrongly. Admin-only, enforced on the route.
   *
   * The lines, subtotal, discount and tax are never touched - they are what was sold and
   * what the cashier gave. A shortfall is written off as `writeOff`, so
   * `grandTotal = subtotal - discount + tax - writeOff` always holds, and every report
   * that sums `grandTotal` (payment methods, refunds, customer spend) follows on its own.
   * The bill number and `paidAt` never change, so the revenue stays on the day it was taken.
   *
   * The change and its history entry are one atomic write, compare-and-set on the revision
   * the admin was looking at - see `billRepository.applyCorrectionIfRevision`.
   */
  async correctPaidBill(id: string, input: CorrectBillInput, actor: AuthenticatedUser): Promise<BillPublic> {
    const bill = await this.getById(id);

    if (bill.status !== BillStatus.PAID) {
      throw new InvalidStateError('Only paid bills can be corrected');
    }
    if ((bill.revision ?? 0) !== input.expectedRevision) {
      throw new InvalidStateError('This bill was changed since you opened it - reload it and try again');
    }

    const changes: BillRevisionChange[] = [];
    const update: Partial<BillDocument> = {};
    const plain = (value: unknown) => (value instanceof Types.ObjectId ? value.toString() : value);
    const track = <K extends keyof BillDocument>(field: K, from: BillDocument[K], to: BillDocument[K]) => {
      if (plain(from) === plain(to)) return;
      changes.push({ field, from: plain(from), to: plain(to) });
      update[field] = to;
    };

    // What the bill charged before any write-off. Fixed for the life of a paid bill.
    const charge = bill.subtotal - bill.discount + bill.tax;
    const currentWriteOff = bill.writeOff ?? 0;

    if (input.amountReceived !== undefined) {
      if (input.amountReceived > charge) {
        throw new PaymentError(
          'The amount received cannot be more than the bill charged - the lines on a paid bill cannot change',
        );
      }
      const writeOff = charge - input.amountReceived;
      // Re-sending the amount the bill already records is not a change, so it must not
      // flatten the cashier's tendered amount and change either.
      if (writeOff !== currentWriteOff) {
        track('writeOff', currentWriteOff, writeOff);
        track('grandTotal', bill.grandTotal, input.amountReceived);
        track('paidAmount', bill.paidAmount, input.amountReceived);
        track('balance', bill.balance, 0);
        update.writeOffReason = writeOff > 0 ? input.reason : null;
      }
    }

    if (input.paymentMethod !== undefined) {
      track('paymentMethod', bill.paymentMethod, input.paymentMethod);
    }
    if (input.notes !== undefined) {
      track('notes', bill.notes ?? '', input.notes);
    }
    if (input.customer?.parentName !== undefined) {
      track('parentName', bill.parentName ?? '', input.customer.parentName);
    }

    let customerMoved = false;
    const phoneNumber = input.customer?.phoneNumber;
    if (phoneNumber !== undefined && phoneNumber !== (bill.phoneNumber ?? '')) {
      track('phoneNumber', bill.phoneNumber ?? '', phoneNumber);
      // A family's bills are matched by phone number or by customer id, so the id has to
      // follow the number or the bill would keep counting towards the old family.
      const customerId = phoneNumber
        ? await customerService.ensureCustomer({
            phoneNumber,
            parentName: input.customer?.parentName || bill.parentName || undefined,
          })
        : null;
      track('customerId', bill.customerId, customerId ? new Types.ObjectId(customerId) : null);
      customerMoved = true;
    }

    if (changes.length === 0) {
      throw new ValidationError('Nothing to correct - every value already matches the bill');
    }

    const editedAt = new Date();
    const editedBy = new Types.ObjectId(actor.id);
    const before = toPublicBill(bill);

    const updated = await billRepository.applyCorrectionIfRevision(
      id,
      input.expectedRevision,
      { ...update, lastEditedAt: editedAt, lastEditedBy: editedBy, lastEditedByName: actor.name },
      {
        revision: input.expectedRevision + 1,
        editedAt,
        editedBy,
        editedByName: actor.name,
        reason: input.reason,
        changes,
      },
    );

    if (!updated) {
      throw new InvalidStateError('This bill was changed since you opened it - reload it and try again');
    }

    if (customerMoved) {
      await playSessionRepository.reassignCustomerByBillId(
        updated._id,
        updated.customerId ? updated.customerId.toString() : null,
      );
      // The family the bill left, then the one it joined.
      await customerService.recomputeStatsForBill(bill);
      await customerService.recomputeStatsForBill(updated);
    } else if ('grandTotal' in update) {
      await customerService.recomputeStatsForBill(updated);
    }

    await auditLogService.record({
      userId: actor.id,
      userName: actor.name,
      action: AuditAction.BILL_CORRECTED,
      entityType: AuditEntityType.BILL,
      entityId: updated.id,
      before,
      after: toPublicBill(updated),
      metadata: {
        reason: input.reason,
        revision: updated.revision,
        changes,
        writeOffDelta: (updated.writeOff ?? 0) - currentWriteOff,
      },
    });

    return toPublicBill(updated);
  },

  async getRevisions(id: string): Promise<BillRevisionPublic[]> {
    const bill = await this.getById(id);
    return [...(bill.revisions ?? [])]
      .sort((a, b) => b.revision - a.revision)
      .map((entry) => ({
        revision: entry.revision,
        editedAt: entry.editedAt,
        editedBy: entry.editedBy.toString(),
        editedByName: entry.editedByName,
        reason: entry.reason,
        changes: entry.changes.map(({ field, from, to }) => ({ field, from, to })),
      }));
  },
};
