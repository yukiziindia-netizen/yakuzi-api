/**
 * Sellers had to move a pre-order's delivery date forward by hand every single
 * day. A listing can now promise "N days after the order" instead.
 *
 * The rule that makes this safe: a lead-time listing STILL carries a date
 * (today + N), because that date column is the pre-order flag every stock gate
 * reads. These pin that pairing and the date arithmetic.
 */
import {
  dateFromLeadDays,
  preOrderFields,
  currentPreOrderDate,
  isPreOrder,
  validLeadDays,
} from './pre-order.util';

// 11:30 pm IST on 13 Dec 2026 is still the 13th in India, though 18:00 UTC.
const LATE_EVENING_IST = new Date('2026-12-13T18:00:00.000Z');
// 00:30 am IST on 14 Dec is the 14th in India, though 19:00 UTC on the 13th.
const JUST_AFTER_MIDNIGHT_IST = new Date('2026-12-13T19:00:00.000Z');

describe('dateFromLeadDays', () => {
  it('is today in India plus N, as UTC midnight', () => {
    expect(dateFromLeadDays(3, LATE_EVENING_IST).toISOString()).toBe(
      '2026-12-16T00:00:00.000Z',
    );
  });

  it('rolls over at midnight India time, not midnight UTC', () => {
    expect(dateFromLeadDays(3, JUST_AFTER_MIDNIGHT_IST).toISOString()).toBe(
      '2026-12-17T00:00:00.000Z',
    );
  });
});

describe('validLeadDays', () => {
  it.each([1, 7, 365])('accepts %p', (n) =>
    expect(validLeadDays(n)).toBe(true),
  );
  it.each([0, -2, 1.5, 366, null, undefined, '7', NaN])('rejects %p', (n) =>
    expect(validLeadDays(n)).toBe(false),
  );
});

describe('preOrderFields', () => {
  it('lead days set both the date and the lead time', () => {
    const f = preOrderFields({ preOrderLeadDays: 5 });
    expect(f.preOrderLeadDays).toBe(5);
    expect(f.preOrderDeliveryDate).toBeInstanceOf(Date);
    expect(isPreOrder(f)).toBe(true);
  });

  it('lead days win when a date arrives too', () => {
    const f = preOrderFields({
      preOrderLeadDays: 5,
      preOrderDeliveryDate: '2027-01-01T00:00:00.000Z',
    });
    expect(f.preOrderLeadDays).toBe(5);
    expect(f.preOrderDeliveryDate?.toISOString()).not.toBe(
      '2027-01-01T00:00:00.000Z',
    );
  });

  it('a fixed date clears any lead time (switching back to a date)', () => {
    const f = preOrderFields({
      preOrderDeliveryDate: '2027-01-01T00:00:00.000Z',
      preOrderLeadDays: null,
    });
    expect(f.preOrderLeadDays).toBeNull();
    expect(f.preOrderDeliveryDate?.toISOString()).toBe(
      '2027-01-01T00:00:00.000Z',
    );
  });

  it('neither turns pre-order off', () => {
    const f = preOrderFields({
      preOrderDeliveryDate: null,
      preOrderLeadDays: null,
    });
    expect(f).toEqual({ preOrderDeliveryDate: null, preOrderLeadDays: null });
    expect(isPreOrder(f)).toBe(false);
  });

  it('an invalid lead time is not a pre-order', () => {
    expect(isPreOrder(preOrderFields({ preOrderLeadDays: 0 }))).toBe(false);
  });
});

describe('currentPreOrderDate (what an order is promised)', () => {
  it('recomputes from the lead time, ignoring a stale stored date', () => {
    const offer = {
      preOrderLeadDays: 3,
      preOrderDeliveryDate: '2026-12-10T00:00:00.000Z',
    };
    expect(currentPreOrderDate(offer, LATE_EVENING_IST)?.toISOString()).toBe(
      '2026-12-16T00:00:00.000Z',
    );
  });

  it('uses the stored date for a fixed-date listing', () => {
    const offer = {
      preOrderLeadDays: null,
      preOrderDeliveryDate: '2027-01-01T00:00:00.000Z',
    };
    expect(currentPreOrderDate(offer)?.toISOString()).toBe(
      '2027-01-01T00:00:00.000Z',
    );
  });

  it('is null for an ordinary listing', () => {
    expect(
      currentPreOrderDate({
        preOrderDeliveryDate: null,
        preOrderLeadDays: null,
      }),
    ).toBeNull();
  });
});
