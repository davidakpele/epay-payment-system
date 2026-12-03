import { prisma } from "../../lib/prisma";
import bcrypt from "bcryptjs";
import Decimal from "decimal.js";
import { z } from "zod";
import { BadRequest, NotFound, WalletError } from "../../common/errors";
import { debitWallet } from "../../common/services/wallet-core";
import {
  recordTransaction,
  newTxnId,
  newReference,
} from "../../common/services/history";
import { recordActivity } from "../../common/services/maintenance-usage";

// -- Schemas ---------------------------------------------------

const money = z
  .string()
  .or(z.number())
  .transform((v) => new Decimal(String(v)));

const base = {
  currency: z.string().min(2).max(10).default("NGN"),
  amount: money,
  transactionPin: z.string().regex(/^\d{4,6}$/),
  idempotencyKey: z.string().min(8).max(100),
};

export const airtimeSchema = z.object({
  ...base,
  phoneNumber: z.string().regex(/^\d{10,15}$/),
  provider: z.string().min(2).max(50),
});

export const dataSchema = z.object({
  ...base,
  phoneNumber: z.string().regex(/^\d{10,15}$/),
  provider: z.string().min(2).max(50),
  bundleName: z.string().min(1).max(100).optional(),
});

export const cableTvSchema = z.object({
  ...base,
  smartCardNumber: z.string().regex(/^[A-Za-z0-9]{5,20}$/),
  provider: z.string().min(2).max(50),
  package: z.string().min(1).max(100),
});

export const electricitySchema = z.object({
  ...base,
  meterNumber: z.string().regex(/^\d{6,20}$/),
  provider: z.string().min(2).max(50),
  meterType: z.enum(["PREPAID", "POSTPAID"]).optional(),
});

export const bettingSchema = z.object({
  ...base,
  bettingPlatform: z.string().min(2).max(50),
  bettingAccountId: z.string().regex(/^[A-Za-z0-9_-]{3,50}$/),
});

export const shoppingSchema = z.object({
  ...base,
  merchant: z.string().min(2).max(100),
  orderId: z.string().min(3).max(50),
});

export type BillInput = {
  currency: string;
  amount: Decimal;
  transactionPin: string;
  idempotencyKey: string;
};

// -- PIN verification (small local helper, mirrors wallet.service) --

async function verifyPin(userId: number, pin: string): Promise<void> {
  const wallet = await prisma.wallet.findUnique({
    where: { userId: BigInt(userId) },
    include: { settings: true },
  });
  if (!wallet) throw NotFound("Wallet not found", "WALLET_NOT_FOUND");
  if (!wallet.active)
    throw new WalletError("Wallet is locked", "WALLET_LOCKED");
  if (!wallet.settings?.isSecure || !wallet.settings.password) {
    throw new WalletError("Transaction PIN not set", "INVALID_PIN");
  }
  const ok = await bcrypt.compare(pin, wallet.settings.password);
  if (!ok) throw new WalletError("Invalid transaction PIN", "INVALID_PIN");
}

// -- Shared bill payment pipeline ------------------------------

export type BillKind =
  | "AIRTIME"
  | "DATA"
  | "CABLETV"
  | "ELECTRICITY"
  | "BETTING"
  | "SHOPPING";

export interface BillContext {
  recipient: string; // phone / smart card / meter / betting id / order id
  provider: string; // network / disco / platform / merchant
  product: string; // bundle / package / bill type
  description: string;
  successMessage: string;
}

/**
 * Simulated bill fulfillment (the Java backend has no real biller either):
 * verify PIN -> idempotency dedupe -> debit wallet -> record BILL_PAYMENT
 * transaction -> record activity (fire and forget) -> return confirmation.
 */
export async function payBill(
  userId: number,
  kind: BillKind,
  input: BillInput,
  ctx: BillContext,
) {
  const currency = input.currency.trim().toUpperCase();
  if (input.amount.lte(0))
    throw BadRequest("Amount must be positive", "INVALID_AMOUNT");

  await verifyPin(userId, input.transactionPin);

  // Idempotency: same key -> return the original transaction untouched.
  const existing = await prisma.transaction.findUnique({
    where: { idempotencyKey: input.idempotencyKey },
  });
  if (existing) {
    return {
      success: true,
      message: "Duplicate request (idempotent)",
      data: {
        transactionId: existing.transactionId,
        reference: existing.reference,
        status: existing.currentStatus,
      },
    };
  }

  const reference = newReference("BIL");
  const txnId = newTxnId();

  const debit = await debitWallet(userId, currency, input.amount);

  const txn = await recordTransaction({
    userId,
    walletId: debit.walletId,
    txnId,
    idempotencyKey: input.idempotencyKey,
    type: "BILL_PAYMENT",
    debitCredit: "DEBIT",
    channel: "BILL",
    status: "DELIVERED",
    grossAmount: input.amount,
    netAmount: input.amount,
    previousBalance: debit.previous,
    runningBalance: debit.current,
    currency,
    accountHolder: ctx.provider,
    description: `${kind} - ${ctx.description}`.slice(0, 500),
    counterpartyName: ctx.provider,
    reference,
  });

  void recordActivity(userId, currency, input.amount, "BILL_PAYMENT");

  return {
    success: true,
    message: ctx.successMessage,
    data: {
      status: "DELIVERED",
      service: kind,
      provider: ctx.provider,
      product: ctx.product,
      recipient: ctx.recipient,
      amount: input.amount.toFixed(2),
      currency,
      reference,
      transactionId: txn.transactionId,
      newBalance: debit.current.toFixed(2),
    },
  };
}

// -- History ---------------------------------------------------

export async function billHistory(userId: number) {
  const rows = await prisma.transaction.findMany({
    where: { userId: BigInt(userId), transactionType: "BILL_PAYMENT" },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return {
    success: true,
    message: "Bill payment history fetched",
    data: rows.map((t) => ({
      id: Number(t.id),
      transactionId: t.transactionId,
      reference: t.reference,
      channel: t.channel,
      grossAmount: new Decimal(t.grossAmount as unknown as string).toFixed(2),
      currency: t.currency,
      status: t.currentStatus,
      description: t.description,
      createdAt: t.createdAt,
    })),
  };
}

// -- Aggregate export (matches the `{ billsService as svc }` import convention) --

export const billsService = {
  payBill,
  billHistory,
  airtimeSchema,
  dataSchema,
  cableTvSchema,
  electricitySchema,
  bettingSchema,
  shoppingSchema,
};
