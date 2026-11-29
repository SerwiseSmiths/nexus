import { Prisma } from '@prisma/client';

// Money columns are Decimal(12,2) rupees (PaymentOrder.amount is the one
// exception: Int paise, mirroring Razorpay). Do arithmetic with Decimal so
// there is no float drift, and convert to a plain number only at the edges
// (API responses, Razorpay paise, display strings).

export type Money = Prisma.Decimal;
type MoneyInput = Prisma.Decimal | number | string;

// Any amount -> Decimal rounded to whole paise.
export const money = (v: MoneyInput): Money => new Prisma.Decimal(v).toDecimalPlaces(2);

// Decimal (or null) -> number of rupees, for responses and comparisons with
// plain numbers coming from request bodies.
export const toRupees = (v: MoneyInput | null | undefined): number =>
  v == null ? 0 : new Prisma.Decimal(v).toDecimalPlaces(2).toNumber();

export const toPaise = (v: MoneyInput): number => money(v).mul(100).toNumber();

// API responses keep sending money as JSON numbers (e.g. "balance": 1499.5),
// exactly as when these columns were Float — Decimal's default toJSON would
// send a string and break the apps. Applied once, on import.
(Prisma.Decimal.prototype as unknown as { toJSON: () => number }).toJSON = function toJSON(this: Prisma.Decimal) {
  return this.toNumber();
};
