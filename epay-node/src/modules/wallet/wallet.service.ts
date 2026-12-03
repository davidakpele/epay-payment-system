import { prisma } from "../../lib/prisma";
import bcrypt from "bcryptjs";
import Decimal from "decimal.js";
import { z } from "zod";
import { BadRequest, NotFound, WalletError } from "../../common/errors";
import {
  recordTransaction,
  newTxnId,
  newReference,
} from "../../common/services/history";
import {
  applyBalanceDelta,
  getBalance,
  creditWallet,
  debitWallet,
} from "../../common/services/wallet-core";
import { recordActivity } from "../../common/services/maintenance-usage";
import { runAsync } from "../../lib/tasks";
import { notify } from "../../common/services/notification";
import type { Request } from "express";

// -- Schemas ---------------------------------------------------

export const createWalletSchema = z.object({
  userId: z.number().int().positive(),
  baseCurrency: z.string().default("NGN"),
});

export const transferSchema = z.object({
  senderUserId: z.number().int().positive().optional(), // derived from JWT normally
  recipientUsername: z.string().min(1),
  currency: z.string().min(2),
  amount: z
    .string()
    .or(z.number())
    .transform((v) => new Decimal(String(v))),
  transactionPin: z.string().min(4).max(6),
  idempotencyKey: z.string().min(8).max(100),
  description: z.string().max(255).optional(),
});

export const addCurrencySchema = z.object({ currency: z.string().min(2) });
export const setDefaultCurrencySchema = z.object({});
export const swapSchema = z.object({
  fromCurrency: z.string().min(2),
  toCurrency: z.string().min(2),
  amount: z
    .string()
    .or(z.number())
    .transform((v) => new Decimal(String(v))),
  transactionPin: z.string().min(4),
  idempotencyKey: z.string().min(8),
});
export const setPinSchema = z.object({
  pin: z.string().regex(/^\d{4,6}$/),
  userId: z.number().int().positive(),
});
export const changePinSchema = z.object({
  oldPin: z.string().regex(/^\d{4,6}$/),
  newPin: z.string().regex(/^\d{4,6}$/),
});
export const adminAdjustSchema = z.object({
  userId: z.number().int().positive(),
  currency: z.string().min(2),
  amount: z
    .string()
    .or(z.number())
    .transform((v) => new Decimal(String(v))), // + credit / - debit
  reason: z.string().max(500),
});
export const refundSchema = z.object({
  userId: z.number().int().positive(),
  currency: z.string().min(2),
  amount: z
    .string()
    .or(z.number())
    .transform((v) => new Decimal(String(v))),
  reference: z.string().optional(),
  reason: z.string().max(500).optional(),
});

export const internalDebitSchema = z.object({
  userId: z.number().int().positive(),
  currency: z.string().min(2),
  amount: z
    .string()
    .or(z.number())
    .transform((v) => new Decimal(String(v))),
  reference: z.string(),
  reason: z.string().max(255).optional(),
});

// -- Create wallet --------------------------------------------

export async function createWalletForUser(
  userId: number,
  baseCurrency = "NGN",
) {
  const existing = await prisma.wallet.findUnique({
    where: { userId: BigInt(userId) },
  });
  if (existing) return existing;

  const currency = await prisma.supportedCurrency.findUnique({
    where: { code: baseCurrency.toUpperCase() },
  });
  if (!currency)
    throw BadRequest(
      `Unsupported base currency: ${baseCurrency}`,
      "INVALID_CURRENCY",
    );

  return prisma.wallet.create({
    data: {
      userId: BigInt(userId),
      active: true,
      balances: {
        create: {
          currencyCode: currency.code,
          currencySymbol: currency.symbol,
          balance: new Decimal(0).toDP(8),
          isDefault: true,
        },
      },
      settings: { create: { isSecure: false } },
    },
    include: { balances: true },
  });
}

// -- Queries --------------------------------------------------

export async function getWalletForUser(userId: number) {
  const wallet = await prisma.wallet.findUnique({
    where: { userId: BigInt(userId) },
    include: { balances: true, settings: true },
  });
  if (!wallet) throw NotFound("Wallet not found");
  return {
    walletId: Number(wallet.id),
    userId,
    active: wallet.active,
    balances: wallet.balances.map((b) => ({
      currency: b.currencyCode,
      symbol: b.currencySymbol,
      balance: new Decimal(b.balance as unknown as string).toFixed(2),
      isDefault: b.isDefault,
    })),
    hasPin: wallet.settings?.isSecure ?? false,
    createdAt: wallet.createdAt,
  };
}

export async function getBalanceFor(userId: number, currency: string) {
  const b = await getBalance(userId, currency);
  return {
    currency: currency.toUpperCase(),
    ...b,
    balance: b.balance.toFixed(2),
  };
}

export async function addCurrency(userId: number, code: string) {
  const cur = await prisma.supportedCurrency.findUnique({
    where: { code: code.toUpperCase() },
  });
  if (!cur || !cur.active)
    throw BadRequest("Currency is not supported", "INVALID_CURRENCY");

  const wallet = await prisma.wallet.findUnique({
    where: { userId: BigInt(userId) },
  });
  if (!wallet) throw NotFound("Wallet not found");

  try {
    await prisma.currencyBalance.create({
      data: {
        walletId: wallet.id,
        currencyCode: cur.code,
        currencySymbol: cur.symbol,
        balance: new Decimal(0).toDP(8),
        isDefault: false,
      },
    });
  } catch {
    return { success: true, message: `You already have a ${cur.code} wallet` };
  }
  return { success: true, message: `${cur.code} wallet added` };
}

export async function setDefaultCurrency(userId: number, code: string) {
  const wallet = await prisma.wallet.findUnique({
    where: { userId: BigInt(userId) },
    include: { balances: true },
  });
  if (!wallet) throw NotFound("Wallet not found");
  const target = wallet.balances.find(
    (b) => b.currencyCode.toUpperCase() === code.toUpperCase(),
  );
  if (!target)
    throw BadRequest(`No ${code} balance on this wallet`, "WALLET_NOT_FOUND");
  await prisma.$transaction([
    ...wallet.balances.map((b) =>
      prisma.currencyBalance.update({
        where: { id: b.id },
        data: { isDefault: b.id === target.id },
      }),
    ),
  ]);
  return {
    success: true,
    message: `${target.currencyCode} is now the default currency`,
  };
}

// -- PIN -------------------------------------------------------

export async function createPin(userId: number, pin: string) {
  const wallet = await prisma.wallet.findUnique({
    where: { userId: BigInt(userId) },
    include: { settings: true },
  });
  if (!wallet) throw NotFound("Wallet not found");
  if (wallet.settings?.isSecure)
    throw new WalletError("Transaction PIN is already set", "INVALID_PIN");

  const hashed = await bcrypt.hash(pin, 10);
  await prisma.walletSettings.upsert({
    where: { walletId: wallet.id },
    create: { walletId: wallet.id, password: hashed, isSecure: true },
    update: { password: hashed, isSecure: true },
  });
  void notify.walletPin(await userEmail(userId), "created");
  return { success: true, message: "Transaction PIN created" };
}

export async function changePin(
  userId: number,
  oldPin: string,
  newPin: string,
) {
  const wallet = await prisma.wallet.findUnique({
    where: { userId: BigInt(userId) },
    include: { settings: true },
  });
  if (!wallet?.settings?.password)
    throw new WalletError("Transaction PIN not set", "INVALID_PIN");
  const ok = await bcrypt.compare(oldPin, wallet.settings.password);
  if (!ok) throw new WalletError("Invalid transaction PIN", "INVALID_PIN");
  await prisma.walletSettings.update({
    where: { walletId: wallet.id },
    data: { password: await bcrypt.hash(newPin, 10) },
  });
  void notify.walletPin(await userEmail(userId), "changed");
  return { success: true, message: "Transaction PIN updated" };
}

async function verifyPin(userId: number, pin: string) {
  const wallet = await prisma.wallet.findUnique({
    where: { userId: BigInt(userId) },
    include: { settings: true },
  });
  if (!wallet) throw NotFound("Wallet not found");
  if (!wallet.active)
    throw new WalletError("Sender wallet is locked", "WALLET_LOCKED");
  if (!wallet.settings?.isSecure || !wallet.settings.password) {
    throw new WalletError("Transaction PIN not set", "INVALID_PIN");
  }
  const ok = await bcrypt.compare(pin, wallet.settings.password);
  if (!ok) throw new WalletError("Invalid transaction PIN", "INVALID_PIN");
  return wallet;
}

async function userEmail(userId: number): Promise<string> {
  const u = await prisma.user.findUnique({ where: { id: BigInt(userId) } });
  return u?.email ?? "unknown";
}

async function fullName(userId: number): Promise<string> {
  const rec = await prisma.userRecord.findUnique({
    where: { userId: BigInt(userId) },
  });
  return rec ? `${rec.firstName} ${rec.lastName}` : "User";
}

// -- Transfer -------------------------------------------------

export async function transfer(
  senderUserId: number,
  input: z.infer<typeof transferSchema>,
  req?: Request,
) {
  const code = input.currency.trim().toUpperCase();
  const amount = input.amount;
  if (amount.lte(0))
    throw BadRequest("Amount must be positive", "INVALID_AMOUNT");

  const cur = await prisma.supportedCurrency.findUnique({ where: { code } });
  if (!cur || !cur.active)
    throw new WalletError(
      `Currency ${code} is not supported`,
      "INVALID_CURRENCY",
    );

  const sender = await prisma.user.findUnique({
    where: { id: BigInt(senderUserId) },
  });
  if (!sender?.enabled)
    throw new WalletError("Sender account is not active", "ACCOUNT_INACTIVE");

  const recipient = await prisma.user.findUnique({
    where: { username: input.recipientUsername },
    include: { record: true },
  });
  if (!recipient)
    throw NotFound("Recipient user does not exist in our system.");
  if (sender.id === recipient.id)
    throw BadRequest("Cannot transfer to yourself", "INVALID_INPUT");

  await verifyPin(senderUserId, input.transactionPin);

  const idemSender = input.idempotencyKey;
  const existing = await prisma.transaction.findFirst({
    where: { idempotencyKey: idemSender },
  });
  if (existing) {
    return {
      success: true,
      message: "Duplicate request (idempotent)",
      data: { transactionId: existing.transactionId },
    };
  }

  const senderResult = await debitWallet(senderUserId, code, amount);
  try {
    const recipientResult = await creditWallet(
      Number(recipient.id),
      code,
      amount,
    );
    const txnId = newTxnId();

    const senderName = await fullName(senderUserId);
    const recipientName = recipient.record
      ? `${recipient.record.firstName} ${recipient.record.lastName}`
      : recipient.username;

    await recordTransaction({
      userId: senderUserId,
      walletId: senderResult.walletId,
      txnId,
      idempotencyKey: idemSender,
      type: "TRANSFER_DEBIT",
      debitCredit: "DEBIT",
      channel: "INTERNAL",
      status: "DELIVERED",
      grossAmount: amount,
      netAmount: amount,
      previousBalance: senderResult.previous,
      runningBalance: senderResult.current,
      currency: code,
      currencySymbol: cur.symbol,
      accountHolder: senderName,
      description: `TRANSFER TO ${recipientName}`,
      counterpartyName: recipientName,
      counterpartyUserId: Number(recipient.id),
      counterpartyWalletId: recipientResult.walletId,
      ipAddress: req
        ? ((req.headers["x-forwarded-for"] as string) ?? null)
        : null,
      userAgent: req?.headers["user-agent"] ?? null,
    });

    await recordTransaction({
      userId: Number(recipient.id),
      walletId: recipientResult.walletId,
      txnId: txnId + "_CR",
      idempotencyKey: idemSender + "_CR",
      type: "TRANSFER_CREDIT",
      debitCredit: "CREDIT",
      channel: "INTERNAL",
      status: "DELIVERED",
      grossAmount: amount,
      netAmount: amount,
      previousBalance: recipientResult.previous,
      runningBalance: recipientResult.current,
      currency: code,
      currencySymbol: cur.symbol,
      accountHolder: recipientName,
      description: `TRANSFER FROM ${senderName}`,
      counterpartyName: senderName,
      counterpartyUserId: senderUserId,
      counterpartyWalletId: senderResult.walletId,
    });

    // Fire-and-forget on the bounded taskExecutor (AsyncConfig port)
    runAsync(() =>
      recordActivity(senderUserId, code, amount, "TRANSFER_DEBIT"),
    );
    runAsync(() =>
      recordActivity(Number(recipient.id), code, amount, "TRANSFER_CREDIT"),
    );
    runAsync(() =>
      notify.debit(
        sender.email,
        amount.toFixed(2),
        code,
        `Transfer to ${recipientName}`,
        senderResult.current.toFixed(2),
      ),
    );
    runAsync(() =>
      notify.credit(
        recipient.email,
        amount.toFixed(2),
        code,
        `Transfer from ${senderName}`,
        recipientResult.current.toFixed(2),
      ),
    );

    return {
      success: true,
      message: `Successfully transferred ${code} ${amount.toFixed(2)} to ${recipientName}`,
      data: {
        transactionId: txnId,
        reference: txnId,
        amount: amount.toFixed(2),
        currency: code,
        recipient: recipientName,
        newBalance: senderResult.current.toFixed(2),
      },
    };
  } catch (e) {
    // compensate on failure of the recording - re-credit sender
    await creditWallet(senderUserId, code, amount);
    throw e;
  }
}

// -- Swap ------------------------------------------------------

export async function swap(userId: number, input: z.infer<typeof swapSchema>) {
  const from = input.fromCurrency.trim().toUpperCase();
  const to = input.toCurrency.trim().toUpperCase();
  if (from === to)
    throw BadRequest("Cannot swap to the same currency", "INVALID_INPUT");
  if (input.amount.lte(0))
    throw BadRequest("Amount must be positive", "INVALID_AMOUNT");

  await verifyPin(userId, input.transactionPin);

  const existing = await prisma.transaction.findUnique({
    where: { idempotencyKey: input.idempotencyKey },
  });
  if (existing)
    return {
      success: true,
      message: "Duplicate request (idempotent)",
      data: { transactionId: existing.transactionId },
    };

  const fromCur = await prisma.supportedCurrency.findUnique({
    where: { code: from },
  });
  const toCur = await prisma.supportedCurrency.findUnique({
    where: { code: to },
  });
  if (!fromCur || !toCur || !fromCur.active || !toCur.active) {
    throw new WalletError(
      "One of the currencies is not supported",
      "INVALID_CURRENCY",
    );
  }

  // rate expressed as units of `to` per unit of `from`
  const rate = new Decimal(fromCur.exchangeRate as unknown as string).dividedBy(
    new Decimal(toCur.exchangeRate as unknown as string),
  );

  const toAmount = input.amount.times(rate);
  if (toAmount.lte(0))
    throw new WalletError("Swap amount too small", "INVALID_AMOUNT");

  const debitRes = await debitWallet(userId, from, input.amount);
  const creditRes = await creditWallet(userId, to, toAmount);
  const txnId = newTxnId();
  const name = await fullName(userId);

  await recordTransaction({
    userId,
    walletId: debitRes.walletId,
    txnId,
    idempotencyKey: input.idempotencyKey,
    type: "CURRENCY_SWAP",
    debitCredit: "DEBIT",
    channel: "INTERNAL",
    status: "DELIVERED",
    grossAmount: input.amount,
    previousBalance: debitRes.previous,
    runningBalance: debitRes.current,
    currency: from,
    currencySymbol: fromCur.symbol,
    accountHolder: name,
    description: `SWAP ${from} TO ${to} @ ${rate.toFixed(6)}`,
  });
  void creditRes;

  return {
    success: true,
    message: `Swapped ${from} ${input.amount.toFixed(2)} to ${to} ${toAmount.toFixed(2)}`,
    data: {
      transactionId: txnId,
      rate: rate.toFixed(6),
      from: input.amount.toFixed(2),
      to: toAmount.toFixed(2),
    },
  };
}

// -- Admin adjust / refund -------------------------------------

export async function adminAdjust(
  input: z.infer<typeof adminAdjustSchema>,
  adminId: number,
) {
  const result = await applyBalanceDelta(
    input.userId,
    input.currency,
    input.amount,
  );
  const txnId = newTxnId();
  await recordTransaction({
    userId: input.userId,
    walletId: result.walletId,
    txnId,
    type: "ADMIN_ADJUSTMENT",
    debitCredit: input.amount.isPositive() ? "CREDIT" : "DEBIT",
    channel: "ADMIN",
    status: "DELIVERED",
    grossAmount: input.amount.abs(),
    previousBalance: result.previous,
    runningBalance: result.current,
    currency: input.currency.toUpperCase(),
    accountHolder: await fullName(input.userId),
    description: `ADMIN ADJUSTMENT: ${input.reason}`,
    reference: newReference("ADJ"),
  });
  void prisma.transactionAuditLog.create({
    data: {
      transactionId: txnId,
      action: "ADMIN_ADJUST",
      performedBy: `ADMIN:${adminId}`,
      reason: input.reason,
    },
  });
  return {
    success: true,
    message: "Balance adjusted",
    data: { newBalance: result.current.toFixed(2) },
  };
}

export async function refund(
  input: z.infer<typeof refundSchema>,
  adminId: number,
) {
  const result = await creditWallet(input.userId, input.currency, input.amount);
  const txnId = newTxnId();
  await recordTransaction({
    userId: input.userId,
    walletId: result.walletId,
    txnId,
    type: "REFUND",
    debitCredit: "CREDIT",
    channel: "ADMIN",
    status: "DELIVERED",
    grossAmount: input.amount,
    previousBalance: result.previous,
    runningBalance: result.current,
    currency: input.currency.toUpperCase(),
    accountHolder: await fullName(input.userId),
    description: `REFUND: ${input.reason ?? "system refund"}`,
    reference: input.reference ?? newReference("RFD"),
  });
  void notify.credit(
    await userEmail(input.userId),
    input.amount.toFixed(2),
    input.currency,
    "Refund processed",
    result.current.toFixed(2),
  );
  void prisma.transactionAuditLog.create({
    data: {
      transactionId: txnId,
      action: "REFUND",
      performedBy: `ADMIN:${adminId}`,
    },
  });
  return { success: true, message: "Refund credited" };
}

// -- Internal service-to-service ops (maintenance/investment/savings) --

export async function internalDebit(
  input: z.infer<typeof internalDebitSchema>,
  kind: string,
) {
  const result = await debitWallet(
    input.userId,
    input.currency,
    input.amount,
  ).catch((e) => {
    if (e instanceof WalletError && e.errorCode === "INSUFFICIENT_BALANCE") {
      return null; // debt path handled by maintenance service
    }
    throw e;
  });
  if (!result)
    return {
      success: false,
      message: "Insufficient balance - recorded as debt",
      data: { reference: input.reference },
    };
  await recordTransaction({
    userId: input.userId,
    walletId: result.walletId,
    type: `${kind.toUpperCase()}_DEBIT`,
    debitCredit: "DEBIT",
    channel: "INTERNAL",
    status: "DELIVERED",
    grossAmount: input.amount,
    previousBalance: result.previous,
    runningBalance: result.current,
    currency: input.currency.toUpperCase(),
    reference: input.reference,
    description: `${kind} debit: ${input.reason ?? ""}`,
  });
  return {
    success: true,
    message: `${kind} debit applied`,
    data: { newBalance: result.current.toFixed(2) },
  };
}

export async function internalCredit(
  input: z.infer<typeof internalDebitSchema>,
  kind: string,
) {
  const result = await creditWallet(input.userId, input.currency, input.amount);
  await recordTransaction({
    userId: input.userId,
    walletId: result.walletId,
    type: `${kind.toUpperCase()}_CREDIT`,
    debitCredit: "CREDIT",
    channel: "INTERNAL",
    status: "DELIVERED",
    grossAmount: input.amount,
    previousBalance: result.previous,
    runningBalance: result.current,
    currency: input.currency.toUpperCase(),
    reference: input.reference,
    description: `${kind} credit: ${input.reason ?? ""}`,
  });
  return {
    success: true,
    message: `${kind} credit applied`,
    data: { newBalance: result.current.toFixed(2) },
  };
}

// -- Aggregate export (matches the `{ walletService as svc }` import convention) --

export const walletService = {
  createWalletSchema,
  transferSchema,
  addCurrencySchema,
  swapSchema,
  setPinSchema,
  changePinSchema,
  adminAdjustSchema,
  refundSchema,
  internalDebitSchema,
  createWalletForUser,
  getWalletForUser,
  getBalanceFor,
  addCurrency,
  setDefaultCurrency,
  createPin,
  changePin,
  transfer,
  swap,
  adminAdjust,
  refund,
  internalDebit,
  internalCredit,
};
