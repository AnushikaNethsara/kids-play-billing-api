/**
 * Packages excluded from the family (multi-child) discount. Children on an excluded package
 * still count toward the family size, their play time is charged in full, and best price
 * compares packages after the discount - so excluding a package never makes a family pay
 * more than the cheapest discounted option. See docs/multi-child-discount.md.
 *
 * The packages are the business's own: Mini Play (LKR 350 per 30m, 5m grace) and Super
 * Play (LKR 600 / 500 / 400 / 400 per hour, 10m grace, per minute, nearest 10), both in
 * the `play-area` best-price group.
 */

import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { app } from './helpers/testApp';
import { createAdmin, createCashier, createPlayPackage } from './helpers/factories';
import { PlaySessionModel } from '../src/modules/play-sessions/playSession.model';
import {
  OvertimeMode,
  RoundingMode,
  SessionPricingMode,
} from '../src/common/constants/pricingModes';

const API = '/api/v1';
const TIERS = [
  { minChildren: 2, percentage: 10 },
  { minChildren: 3, percentage: 20 },
  { minChildren: 4, percentage: 25 },
];

let ticketCounter = 0;
function nextTicketCode(): string {
  ticketCounter += 1;
  return `KPA1:fam-${Date.now()}-${ticketCounter}`;
}

function auth(token: string) {
  return { Authorization: `Bearer ${token}` };
}

async function setTiers(adminToken: string) {
  const res = await request(app)
    .patch(`${API}/settings`)
    .set(auth(adminToken))
    .send({ multiChildDiscountTiers: TIERS });
  expect(res.status).toBe(200);
}

function createMini(multiChildDiscountEligible = false) {
  return createPlayPackage({
    name: 'Mini Play',
    durationMinutes: 30,
    price: 35_000,
    pricingMode: SessionPricingMode.BLOCK_WITH_GRACE,
    graceMinutes: 5,
    priceGroup: 'play-area',
    multiChildDiscountEligible,
  });
}

function createSuper() {
  return createPlayPackage({
    name: 'Super Play',
    durationMinutes: 60,
    price: 60_000,
    pricingMode: SessionPricingMode.TIERED_HOURLY,
    graceMinutes: 10,
    tieredPricing: {
      hourlyRates: [60_000, 50_000, 40_000, 40_000],
      overtimeMode: OvertimeMode.PER_MINUTE,
      overtimeBlockMinutes: 15,
      roundingStep: 1_000,
      roundingMode: RoundingMode.NEAREST,
    },
    priceGroup: 'play-area',
  });
}

/**
 * One fixed check-out time for the whole test file's checkouts, a minute in the past, so
 * each ticket is billed for exactly the minutes asked - no ceiling on a few stray seconds.
 */
function checkOutTime(): Date {
  return new Date(Math.floor(Date.now() / 60_000) * 60_000 - 60_000);
}

async function checkIn(
  token: string,
  playPackageId: string,
  minutes: number,
  checkOutAt: Date,
  childNames: string[] = ['Kasun'],
) {
  const ticketCode = nextTicketCode();
  const res = await request(app)
    .post(`${API}/play-sessions`)
    .set(auth(token))
    .send({
      ticketCode,
      childNames,
      playPackageId,
      checkInAt: new Date(checkOutAt.getTime() - minutes * 60_000).toISOString(),
      customer: { parentName: 'Nimal Perera', phoneNumber: '0771234567' },
    });
  expect(res.status).toBe(201);
  return { ticketCode, session: res.body.data };
}

async function checkOut(token: string, ticketCodes: string[], checkOutAt: Date) {
  const res = await request(app)
    .post(`${API}/bills/from-sessions`)
    .set(auth(token))
    .send({ ticketCodes, checkOutAt: checkOutAt.toISOString() });
  expect(res.status).toBe(201);
  return res.body.data;
}

describe('family discount - excluding a package', () => {
  it('creates a package eligible by default, and lets an admin exclude it', async () => {
    const { accessToken: adminToken } = await createAdmin();

    const created = await request(app)
      .post(`${API}/play-packages`)
      .set(auth(adminToken))
      .send({ name: 'Mini Play', durationMinutes: 30, price: 35_000 });
    expect(created.status).toBe(201);
    expect(created.body.data.multiChildDiscountEligible).toBe(true);

    const excluded = await request(app)
      .patch(`${API}/play-packages/${created.body.data.id}`)
      .set(auth(adminToken))
      .send({ multiChildDiscountEligible: false });
    expect(excluded.status).toBe(200);
    expect(excluded.body.data.multiChildDiscountEligible).toBe(false);

    const createdExcluded = await request(app)
      .post(`${API}/play-packages`)
      .set(auth(adminToken))
      .send({
        name: 'Mini Play 2',
        durationMinutes: 30,
        price: 35_000,
        multiChildDiscountEligible: false,
      });
    expect(createdExcluded.body.data.multiChildDiscountEligible).toBe(false);
  });

  it('refuses a non-boolean value', async () => {
    const { accessToken: adminToken } = await createAdmin();
    const mini = await createMini();
    const res = await request(app)
      .patch(`${API}/play-packages/${mini.id}`)
      .set(auth(adminToken))
      .send({ multiChildDiscountEligible: 'no' });
    expect(res.status).toBe(400);
  });

  it('snapshots the setting onto the ticket and its comparable rates at check-in', async () => {
    const { accessToken } = await createCashier();
    const mini = await createMini();
    const superPlay = await createSuper();
    const { session } = await checkIn(accessToken, mini.id, 20, checkOutTime());

    expect(session.multiChildDiscountEligible).toBe(false);
    expect(session.alternativeRates).toHaveLength(1);
    expect(session.alternativeRates[0]).toMatchObject({
      playPackageId: superPlay.id,
      multiChildDiscountEligible: true,
    });
  });

  it('example 1: one child, 45 minutes - unchanged, Mini Play at 525', async () => {
    const { accessToken: adminToken } = await createAdmin();
    const { accessToken } = await createCashier();
    await setTiers(adminToken);
    const mini = await createMini();
    await createSuper();
    const at = checkOutTime();
    const { ticketCode } = await checkIn(accessToken, mini.id, 45, at);

    const bill = await checkOut(accessToken, [ticketCode], at);
    expect(bill).toMatchObject({ subtotal: 52_500, multiChildDiscount: 0, grandTotal: 52_500 });
  });

  it('example 2: 2 kids, 25 minutes - Mini Play in full, no family discount', async () => {
    const { accessToken: adminToken } = await createAdmin();
    const { accessToken } = await createCashier();
    await setTiers(adminToken);
    const mini = await createMini();
    await createSuper();
    const at = checkOutTime();
    const { ticketCode } = await checkIn(accessToken, mini.id, 25, at, ['Kasun', 'Nimali']);

    const bill = await checkOut(accessToken, [ticketCode], at);
    expect(bill).toMatchObject({
      subtotal: 70_000,
      multiChildDiscount: 0,
      multiChildDiscountPercentage: 0,
      multiChildCount: 0,
      discount: 0,
      grandTotal: 70_000,
    });
    expect(bill.items[0]).toMatchObject({
      packageName: 'Mini Play',
      multiChildDiscountEligible: false,
    });
  });

  it('example 4: 3 kids, 48 minutes - charged Super Play less 20% (1,440), not Mini Play in full (1,680)', async () => {
    const { accessToken: adminToken } = await createAdmin();
    const { accessToken } = await createCashier();
    await setTiers(adminToken);
    const mini = await createMini();
    await createSuper();
    const at = checkOutTime();
    const { ticketCode } = await checkIn(accessToken, mini.id, 48, at, ['A', 'B', 'C']);

    const bill = await checkOut(accessToken, [ticketCode], at);
    expect(bill).toMatchObject({
      subtotal: 180_000,
      multiChildDiscount: 36_000,
      multiChildDiscountPercentage: 20,
      multiChildCount: 3,
      grandTotal: 144_000,
    });
    expect(bill.items[0]).toMatchObject({
      packageName: 'Super Play',
      lineTotal: 180_000,
      multiChildDiscountEligible: true,
      chosenPackageName: 'Mini Play',
      chosenLineTotal: 56_000,
    });
  });

  it('before the change (Mini Play eligible), the same visit stays on Mini Play at 1,344', async () => {
    const { accessToken: adminToken } = await createAdmin();
    const { accessToken } = await createCashier();
    await setTiers(adminToken);
    const mini = await createMini(true);
    await createSuper();
    const at = checkOutTime();
    const { ticketCode } = await checkIn(accessToken, mini.id, 48, at, ['A', 'B', 'C']);

    const bill = await checkOut(accessToken, [ticketCode], at);
    expect(bill).toMatchObject({
      subtotal: 168_000,
      multiChildDiscount: 33_600,
      grandTotal: 134_400,
    });
    expect(bill.items[0]).toMatchObject({
      packageName: 'Mini Play',
      multiChildDiscountEligible: true,
    });
  });

  it('example 5: 4 kids, 42 minutes - Super Play less 25% (1,800)', async () => {
    const { accessToken: adminToken } = await createAdmin();
    const { accessToken } = await createCashier();
    await setTiers(adminToken);
    const mini = await createMini();
    await createSuper();
    const at = checkOutTime();
    const { ticketCode } = await checkIn(accessToken, mini.id, 42, at, ['A', 'B', 'C', 'D']);

    const bill = await checkOut(accessToken, [ticketCode], at);
    expect(bill).toMatchObject({
      subtotal: 240_000,
      multiChildDiscount: 60_000,
      grandTotal: 180_000,
    });
  });

  it('example 6: 2 kids, 1h 30m - Super Play keeps its discount, unchanged', async () => {
    const { accessToken: adminToken } = await createAdmin();
    const { accessToken } = await createCashier();
    await setTiers(adminToken);
    await createMini();
    const superPlay = await createSuper();
    const at = checkOutTime();
    const { ticketCode } = await checkIn(accessToken, superPlay.id, 90, at, ['A', 'B']);

    const bill = await checkOut(accessToken, [ticketCode], at);
    expect(bill).toMatchObject({
      subtotal: 170_000,
      multiChildDiscount: 17_000,
      grandTotal: 153_000,
    });
  });

  it('example 7: separate tickets checked out together - the Mini Play child counts but pays in full', async () => {
    const { accessToken: adminToken } = await createAdmin();
    const { accessToken } = await createCashier();
    await setTiers(adminToken);
    const mini = await createMini();
    const superPlay = await createSuper();
    const at = checkOutTime();
    const kidA = await checkIn(accessToken, mini.id, 25, at, ['A']);
    const kidB = await checkIn(accessToken, superPlay.id, 90, at, ['B']);
    const kidC = await checkIn(accessToken, superPlay.id, 90, at, ['C']);

    const bill = await checkOut(
      accessToken,
      [kidA.ticketCode, kidB.ticketCode, kidC.ticketCode],
      at,
    );
    expect(bill).toMatchObject({
      subtotal: 205_000,
      multiChildCount: 3,
      multiChildDiscountPercentage: 20,
      multiChildDiscount: 34_000,
      grandTotal: 171_000,
    });
    const lines = bill.items.map(
      (item: { packageName: string; lineTotal: number; multiChildDiscountEligible: boolean }) => [
        item.packageName,
        item.lineTotal,
        item.multiChildDiscountEligible,
      ],
    );
    expect(lines).toEqual([
      ['Mini Play', 35_000, false],
      ['Super Play', 85_000, true],
      ['Super Play', 85_000, true],
    ]);
  });

  it('example 8: the same tickets on separate bills get no family discount', async () => {
    const { accessToken: adminToken } = await createAdmin();
    const { accessToken } = await createCashier();
    await setTiers(adminToken);
    const mini = await createMini();
    const superPlay = await createSuper();
    const at = checkOutTime();
    const kidA = await checkIn(accessToken, mini.id, 25, at, ['A']);
    const kidB = await checkIn(accessToken, superPlay.id, 90, at, ['B']);

    expect((await checkOut(accessToken, [kidA.ticketCode], at)).multiChildDiscount).toBe(0);
    expect((await checkOut(accessToken, [kidB.ticketCode], at)).multiChildDiscount).toBe(0);
  });

  it('example 10: a ticket keeps the setting it was checked in under', async () => {
    const { accessToken: adminToken } = await createAdmin();
    const { accessToken } = await createCashier();
    await setTiers(adminToken);
    const mini = await createMini(true);
    await createSuper();
    const at = checkOutTime();
    const { ticketCode } = await checkIn(accessToken, mini.id, 25, at, ['A', 'B']);

    // Mini Play is excluded while the children are playing.
    const res = await request(app)
      .patch(`${API}/play-packages/${mini.id}`)
      .set(auth(adminToken))
      .send({ multiChildDiscountEligible: false });
    expect(res.status).toBe(200);

    const bill = await checkOut(accessToken, [ticketCode], at);
    expect(bill).toMatchObject({ subtotal: 70_000, multiChildDiscount: 7_000, grandTotal: 63_000 });
  });

  it('treats a ticket from before the setting as eligible', async () => {
    const { accessToken: adminToken } = await createAdmin();
    const { accessToken } = await createCashier();
    await setTiers(adminToken);
    const mini = await createMini();
    await createSuper();
    const at = checkOutTime();
    const { ticketCode } = await checkIn(accessToken, mini.id, 25, at, ['A', 'B']);
    await PlaySessionModel.collection.updateOne(
      { ticketCode },
      {
        $unset: {
          multiChildDiscountEligible: '',
          'alternativeRates.$[].multiChildDiscountEligible': '',
        },
      },
    );

    const bill = await checkOut(accessToken, [ticketCode], at);
    expect(bill).toMatchObject({ subtotal: 70_000, multiChildDiscount: 7_000, grandTotal: 63_000 });
    expect(bill.items[0].multiChildDiscountEligible).toBe(true);
  });

  it('pays the bill with the amount the draft showed', async () => {
    const { accessToken: adminToken } = await createAdmin();
    const { accessToken } = await createCashier();
    await setTiers(adminToken);
    const mini = await createMini();
    const superPlay = await createSuper();
    const at = checkOutTime();
    const kidA = await checkIn(accessToken, mini.id, 25, at, ['A']);
    const kidB = await checkIn(accessToken, superPlay.id, 90, at, ['B', 'C']);
    const draft = await checkOut(accessToken, [kidA.ticketCode, kidB.ticketCode], at);

    const paid = await request(app)
      .post(`${API}/bills/${draft.id}/complete`)
      .set(auth(accessToken))
      .send({ paymentMethod: 'CASH' });
    expect(paid.status).toBe(200);
    expect(paid.body.data.bill).toMatchObject({
      subtotal: draft.subtotal,
      multiChildDiscount: 34_000,
      grandTotal: draft.grandTotal,
      status: 'PAID',
    });
    expect(draft.grandTotal).toBe(171_000);
  });

  it('applies to the flat-price path too: only eligible packages are discounted', async () => {
    const { accessToken: adminToken } = await createAdmin();
    const { accessToken } = await createCashier();
    await setTiers(adminToken);
    const mini = await createMini();
    const eligible = await createPlayPackage({
      name: '1 Hour',
      durationMinutes: 60,
      price: 80_000,
    });

    const res = await request(app)
      .post(`${API}/bills`)
      .set(auth(accessToken))
      .send({
        items: [
          { childName: 'A', playPackageId: mini.id, quantity: 1 },
          { childName: 'B', playPackageId: eligible.id, quantity: 1 },
        ],
      });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      subtotal: 115_000,
      multiChildCount: 2,
      multiChildDiscountPercentage: 10,
      multiChildDiscount: 8_000,
      grandTotal: 107_000,
    });
  });

  it('previews a family ticket on the scan at the package it would be charged alone', async () => {
    const { accessToken: adminToken } = await createAdmin();
    const { accessToken } = await createCashier();
    await setTiers(adminToken);
    const mini = await createMini();
    await createSuper();
    const { ticketCode } = await checkIn(accessToken, mini.id, 48, new Date(), ['A', 'B', 'C']);

    const res = await request(app)
      .get(`${API}/play-sessions/ticket/${encodeURIComponent(ticketCode)}`)
      .set(auth(accessToken));
    expect(res.status).toBe(200);
    expect(res.body.data.quote.pricedAs).toMatchObject({ packageName: 'Super Play' });
    expect(res.body.data.quote.lineTotal).toBe(180_000);
  });
});
