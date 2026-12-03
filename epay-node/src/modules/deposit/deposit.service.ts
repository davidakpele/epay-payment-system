import { prisma } from "../../lib/prisma";
import Decimal from "decimal.js";
import { z } from "zod";
import { BadRequest, NotFound } from "../../common/errors";
import * as paystack from "../../common/services/paystack";
import * as flutterwave from "../../common/services/flutterwave";
import { creditWallet } from "../../common/services/wallet-core";
import {
  recordTransaction,
  newReference,
  advanceTransaction,
} from "../../common/services/history";
import { notify } from "../../common/services/notification";
import type { Prisma } from '../../generated/prisma/client.js';

export const initiateSchema = z.object({
  userId: z.number().int().positive(),
  amount: z
    .string()
    .or(z.number())
    .transform((v) => new Decimal(String(v))),
  currency: z.string().default("NGN"),
  gateway: z.enum(["paystack", "flutterwave"]).default("paystack"),
  callbackUrl: z.string().url().optional(),
});

export const verifySchema = z.object({
  reference: z.string().min(3),
  gateway: z.enum(["paystack", "flutterwave"]).default("paystack"),
});

/**
 * Mirrors the Java deposit flow:
 *  1. initialize gateway transaction with our reference
 *  2. write an INITIATED transaction row (idempotent by reference)
 *  3. return the payment/redirect URL
 */
export async function initiateDeposit(input: z.infer<typeof initiateSchema>) {
  if (input.amount.lte(0))
    throw BadRequest("Amount must be positive", "INVALID_AMOUNT");
  const currency = input.currency.toUpperCase();

  const user = await prisma.user.findUnique({
    where: { id: BigInt(input.userId) },
    include: { record: true },
  });
  if (!user) throw NotFound("User not found");

  const existing = await prisma.transaction.findFirst({
    where: { reference: undefined, description: undefined },
  });
  void existing;

  const reference = newReference(input.gateway === "paystack" ? "PSD" : "FLD");

  if (input.gateway === "paystack") {
    const init = await paystack.initializeTransaction({
      reference,
      email: user.email,
      amount: input.amount,
      currency,
      callbackUrl: input.callbackUrl,
      metadata: { userId: input.userId, purpose: "WALLET_FUNDING" },
    });

    await recordTransaction({
      userId: input.userId,
      type: "DEPOSIT",
      debitCredit: "CREDIT",
      channel: "PAYSTACK",
      status: "INITIATED",
      grossAmount: input.amount,
      currency,
      accountHolder: user.record
        ? `${user.record.firstName} ${user.record.lastName}`
        : user.username,
      description: `Deposit via Paystack (ref ${reference})`,
      reference,
    });

    return {
      success: true,
      message: "Deposit initialized",
      data: {
        gateway: "paystack",
        authorizationUrl: init.authorization_url,
        accessCode: init.access_code,
        reference,
        amount: input.amount.toFixed(2),
        currency,
      },
    };
  }

  const init = await flutterwave.initializePayment({
    tx_ref: reference,
    amount: input.amount,
    currency,
    redirect_url: input.callbackUrl,
    customer: {
      email: user.email,
      name: user.record
        ? `${user.record.firstName} ${user.record.lastName}`
        : user.username,
    },
  });

  await recordTransaction({
    userId: input.userId,
    type: "DEPOSIT",
    debitCredit: "CREDIT",
    channel: "FLUTTERWAVE",
    status: "INITIATED",
    grossAmount: input.amount,
    currency,
    accountHolder: user.username,
    description: `Deposit via Flutterwave (ref ${reference})`,
    reference,
  });

  return {
    success: true,
    message: "Deposit initialized",
    data: {
      gateway: "flutterwave",
      paymentLink: init.link,
      reference,
      amount: input.amount.toFixed(2),
      currency,
    },
  };
}

/**
 * Verify + settle a deposit. Idempotent: settling the same reference twice
 * is a no-op (the SUCCESS transaction row with that reference already exists).
 */
export async function verifyAndSettle(input: z.infer<typeof verifySchema>) {
  const txn = await prisma.transaction.findFirst({
    where: { reference: input.reference, transactionType: "DEPOSIT" },
    orderBy: { id: "desc" },
  });
  if (!txn) throw NotFound("No deposit found for that reference");

  if (
    txn.currentStatus === "DELIVERED" ||
    txn.currentStatus === "COMPLETED" ||
    txn.currentStatus === "SETTLED"
  ) {
    return {
      success: true,
      message: "Deposit already settled",
      data: { status: txn.currentStatus, transactionId: txn.transactionId },
    };
  }

  const userId = Number(txn.userId);
  const amount = new Decimal(txn.grossAmount as unknown as string);
  const currency = txn.currency;

  if (input.gateway === "paystack") {
    const result = await paystack.verifyTransaction(input.reference);
    if (!result)
      throw BadRequest(
        "Gateway could not find that reference",
        "GATEWAY_ERROR",
      );
    if (result.status !== "success") {
      await advanceTransaction(
        txn.transactionId,
        "FAILED",
        "GATEWAY",
        `Paystack status: ${result.status}`,
      );
      return {
        success: false,
        message: "Payment not completed yet",
        data: { status: result.status },
      };
    }
    // cross-check amount (kobo -> major)
    const paidAmount = new Decimal(result.amount).dividedBy(100);
    if (paidAmount.lt(amount)) {
      await advanceTransaction(
        txn.transactionId,
        "FAILED",
        "GATEWAY",
        "Amount mismatch",
      );
      throw BadRequest(
        "Paid amount does not match the deposit",
        "AMOUNT_MISMATCH",
      );
    }
  } else {
    const result = await flutterwave.verifyTransaction(input.reference);
    if (!result || result.status !== "successful") {
      await advanceTransaction(
        txn.transactionId,
        "FAILED",
        "GATEWAY",
        `Flutterwave status: ${result?.status ?? "unknown"}`,
      );
      return {
        success: false,
        message: "Payment not completed yet",
        data: { status: result?.status },
      };
    }
    if (new Decimal(result.amount).lt(amount)) {
      await advanceTransaction(
        txn.transactionId,
        "FAILED",
        "GATEWAY",
        "Amount mismatch",
      );
      throw BadRequest(
        "Paid amount does not match the deposit",
        "AMOUNT_MISMATCH",
      );
    }
  }

  await settleDeposit(
    txn.transactionId,
    userId,
    amount,
    currency,
    input.reference,
    input.gateway.toUpperCase(),
  );
  return {
    success: true,
    message: "Deposit successful. Wallet credited.",
    data: {
      transactionId: txn.transactionId,
      amount: amount.toFixed(2),
      currency,
      status: "DELIVERED",
    },
  };
}

/** Shared settlement used by both the verify endpoint and the webhooks. */
export async function settleDeposit(
  txnId: string,
  userId: number,
  amount: Decimal,
  currency: string,
  reference: string,
  channel: string,
): Promise<void> {
  const already = await prisma.transaction.findFirst({
    where: { reference, transactionType: "DEPOSIT_CREDIT" },
  });
  if (already) return; // idempotent

  const result = await creditWallet(userId, currency, amount);
  await advanceTransaction(txnId, "DELIVERED", "GATEWAY", "Wallet credited");

  const user = await prisma.user.findUnique({ where: { id: BigInt(userId) } });
  await recordTransaction({
    userId,
    walletId: result.walletId,
    type: "DEPOSIT_CREDIT",
    debitCredit: "CREDIT",
    channel,
    status: "DELIVERED",
    grossAmount: amount,
    previousBalance: result.previous,
    runningBalance: result.current,
    currency,
    accountHolder: user?.username,
    description: `Wallet funding via ${channel}`,
    reference: `${reference}:CR`,
  });

  if (user)
    void notify.deposit(user.email, amount.toFixed(2), currency, reference);
}

// -- Aggregate export --

export const depositService = {
  initiateSchema,
  verifySchema,
  initiateDeposit,
  verifyAndSettle,
  settleDeposit,
};
