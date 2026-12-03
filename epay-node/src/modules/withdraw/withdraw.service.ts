import { prisma } from "../../lib/prisma";
import Decimal from "decimal.js";
import { z } from "zod";
import { BadRequest, NotFound, WalletError } from "../../common/errors";
import * as paystack from "../../common/services/paystack";
import { debitWallet, creditWallet } from "../../common/services/wallet-core";
import {
  recordTransaction,
  advanceTransaction,
  newReference,
} from "../../common/services/history";
import { recordActivity } from "../../common/services/maintenance-usage";
import { notify } from "../../common/services/notification";

export const userWithdrawSchema = z.object({
  senderUserId: z.number().int().positive().optional(),
  recipientUsername: z.string().min(1),
  currency: z.string().min(2),
  amount: z
    .string()
    .or(z.number())
    .transform((v) => new Decimal(String(v))),
  transactionPin: z.string().min(4),
  idempotencyKey: z.string().min(8),
  description: z.string().max(255).optional(),
});

export const bankWithdrawSchema = z.object({
  userId: z.number().int().positive().optional(),
  currency: z.string().default("NGN"),
  amount: z
    .string()
    .or(z.number())
    .transform((v) => new Decimal(String(v))),
  transactionPin: z.string().min(4),
  bankCode: z.string().min(3),
  accountNumber: z.string().min(6),
  accountName: z.string().min(2),
  reason: z.string().optional(),
  idempotencyKey: z.string().min(8),
});

async function verifyWalletPin(userId: number, pin: string) {
  const wallet = await prisma.wallet.findUnique({
    where: { userId: BigInt(userId) },
    include: { settings: true },
  });
  if (!wallet) throw NotFound("Wallet not found");
  if (!wallet.active)
    throw new WalletError("Wallet is locked", "WALLET_LOCKED");
  if (!wallet.settings?.isSecure)
    throw new WalletError("Transaction PIN not set", "INVALID_PIN");
  const bcrypt = (await import("bcryptjs")).default;
  if (!(await bcrypt.compare(pin, wallet.settings.password!))) {
    throw new WalletError("Invalid transaction PIN", "INVALID_PIN");
  }
}

/** Wallet-to-wallet withdrawal to another ePay user (mirrors /withdrawals/user). */
export async function userWithdraw(
  senderUserId: number,
  input: z.infer<typeof userWithdrawSchema>,
  meta: { ip?: string },
) {
  const code = input.currency.trim().toUpperCase();
  if (input.amount.lte(0))
    throw BadRequest("Amount must be positive", "INVALID_AMOUNT");

  const recipient = await prisma.user.findUnique({
    where: { username: input.recipientUsername },
  });
  if (!recipient) throw NotFound("Recipient user does not exist");
  if (recipient.id === BigInt(senderUserId))
    throw BadRequest("Cannot withdraw to yourself", "INVALID_INPUT");

  await verifyWalletPin(senderUserId, input.transactionPin);

  const existing = await prisma.transaction.findUnique({
    where: { idempotencyKey: input.idempotencyKey },
  });
  if (existing)
    return {
      success: true,
      message: "Duplicate request (idempotent)",
      data: { transactionId: existing.transactionId },
    };

  const debitRes = await debitWallet(senderUserId, code, input.amount);
  const creditRes = await creditWallet(
    Number(recipient.id),
    code,
    input.amount,
  );
  const txnId = newReference("WDL");

  await recordTransaction({
    userId: senderUserId,
    walletId: debitRes.walletId,
    type: "WITHDRAWAL_DEBIT",
    debitCredit: "DEBIT",
    channel: "INTERNAL",
    status: "DELIVERED",
    grossAmount: input.amount,
    previousBalance: debitRes.previous,
    runningBalance: debitRes.current,
    currency: code,
    accountHolder: "You",
    description:
      input.description ?? `Withdrawal to ${input.recipientUsername}`,
    counterpartyName: input.recipientUsername,
    counterpartyUserId: Number(recipient.id),
    idempotencyKey: input.idempotencyKey,
    ipAddress: meta.ip ?? null,
  });

  await recordTransaction({
    userId: Number(recipient.id),
    walletId: creditRes.walletId,
    type: "WITHDRAWAL_CREDIT",
    debitCredit: "CREDIT",
    channel: "INTERNAL",
    status: "DELIVERED",
    grossAmount: input.amount,
    previousBalance: creditRes.previous,
    runningBalance: creditRes.current,
    currency: code,
    accountHolder: input.recipientUsername,
    description: `Received from user #${senderUserId}`,
    counterpartyUserId: senderUserId,
  });

  void recordActivity(senderUserId, code, input.amount, "WITHDRAWAL");
  const sender = await prisma.user.findUnique({
    where: { id: BigInt(senderUserId) },
  });
  if (sender)
    void notify.debit(
      sender.email,
      input.amount.toFixed(2),
      code,
      `Withdrawal to ${input.recipientUsername}`,
      debitRes.current.toFixed(2),
    );

  return {
    success: true,
    message: `Withdrew ${code} ${input.amount.toFixed(2)} to ${input.recipientUsername}`,
    data: {
      transactionId: txnId,
      newBalance: debitRes.current.toFixed(2),
      currency: code,
    },
  };
}

/** Bank withdrawal via Paystack transfer (mirrors /withdrawals/bank). */
export async function bankWithdraw(
  userId: number,
  input: z.infer<typeof bankWithdrawSchema>,
  meta: { ip?: string },
) {
  const code = input.currency.trim().toUpperCase();
  if (input.amount.lte(0))
    throw BadRequest("Amount must be positive", "INVALID_AMOUNT");
  if (code !== "NGN")
    throw BadRequest(
      "Only NGN bank payouts are currently supported",
      "INVALID_CURRENCY",
    );

  const user = await prisma.user.findUnique({
    where: { id: BigInt(userId) },
    include: { record: true },
  });
  if (!user) throw NotFound("User not found");

  await verifyWalletPin(userId, input.transactionPin);

  const existing = await prisma.transaction.findUnique({
    where: { idempotencyKey: input.idempotencyKey },
  });
  if (existing)
    return {
      success: true,
      message: "Duplicate request (idempotent)",
      data: { transactionId: existing.transactionId },
    };

  const reference = newReference("PWD");

  // Create recipient + transfer on Paystack
  const recipient = await paystack.createRecipient({
    type: "nuban",
    name: input.accountName,
    account_number: input.accountNumber,
    bank_code: input.bankCode,
  });

  // Debit immediately (PENDING settlement), refund on failure webhook
  const debitRes = await debitWallet(userId, code, input.amount);

  const txnId = newReference("WDL");
  await recordTransaction({
    userId,
    walletId: debitRes.walletId,
    type: "BANK_WITHDRAWAL",
    debitCredit: "DEBIT",
    channel: "PAYSTACK",
    status: "PENDING",
    grossAmount: input.amount,
    previousBalance: debitRes.previous,
    runningBalance: debitRes.current,
    currency: code,
    accountHolder: user.record
      ? `${user.record.firstName} ${user.record.lastName}`
      : user.username,
    description: `Bank withdrawal to ${input.accountName} (${input.accountNumber})`,
    reference,
    idempotencyKey: input.idempotencyKey,
    ipAddress: meta.ip ?? null,
  });

  try {
    const transfer = await paystack.createTransfer({
      source: "balance",
      amount: input.amount,
      recipient: recipient.recipient_code,
      reason: input.reason ?? "ePay payout",
      reference,
    });

    return {
      success: true,
      message: "Withdrawal initiated. Funds will arrive shortly.",
      data: {
        transactionId: txnId,
        reference,
        transferCode: transfer.transfer_code,
        status: transfer.status,
      },
    };
  } catch (e) {
    // Compensation: transfer creation failed - credit back immediately
    const refund = await creditWallet(userId, code, input.amount);
    await advanceTransaction(txnId, "FAILED", "GATEWAY", (e as Error).message);
    void notify.credit(
      user.email,
      input.amount.toFixed(2),
      code,
      "Withdrawal failed - amount refunded",
      refund.current.toFixed(2),
    );
    throw e;
  }
}

// -- Aggregate export --

export const withdrawService = {
  userWithdrawSchema,
  bankWithdrawSchema,
  userWithdraw,
  bankWithdraw,
};
