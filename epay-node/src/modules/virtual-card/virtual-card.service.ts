import { prisma } from "../../lib/prisma";
import bcrypt from "bcryptjs";
import Decimal from "decimal.js";
import { z } from "zod";
import { randomUUID } from "crypto";
import { BadRequest, NotFound, WalletError, Forbidden } from "../../common/errors";
import { debitWallet, creditWallet } from "../../common/services/wallet-core";
import { recordTransaction, newTxnId, newReference } from "../../common/services/history";
import { recordActivity } from "../../common/services/maintenance-usage";
import type { Request } from "express";
import type { VirtualCard } from '../../generated/prisma/client.js';

// Mastercard-style BIN used for internally generated cards (Java parity).
const CARD_BIN = "533457";

// -- Schemas ---------------------------------------------------

const money = z
  .string()
  .or(z.number())
  .transform((v) => new Decimal(String(v)));

export const issueCardSchema = z.object({
  currency: z.string().min(2).max(3),
  cardType: z.enum(["VIRTUAL", "PREMIUM"]),
  cardHolderName: z.string().min(2).max(50).optional(),
  idempotencyKey: z.string().min(8).max(100).optional(),
});

export const updateCardSchema = z.object({
  spendingLimit: money.optional(),
  limitPeriod: z.enum(["DAILY", "WEEKLY", "MONTHLY"]).optional(),
});

export const statusSchema = z.object({
  status: z.enum(["ACTIVE", "FROZEN", "CANCELLED"]),
  reason: z.string().max(255).optional(),
});

export const fundCardSchema = z.object({
  amount: money,
  transactionPin: z.string().min(4).max(6),
  idempotencyKey: z.string().min(8).max(100),
});

// -- Helpers ---------------------------------------------------

function randDigits(n: number): string {
  let s = "";
  for (let i = 0; i < n; i++) s += Math.floor(Math.random() * 10).toString();
  return s;
}

async function generateUniqueCardNumber(): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = CARD_BIN + randDigits(10);
    const clash = await prisma.virtualCard.findUnique({
      where: { cardNumber: candidate },
    });
    if (!clash) return candidate;
  }
  throw new Error("Could not generate a unique card number");
}

async function verifyPin(userId: number, pin: string) {
  const wallet = await prisma.wallet.findUnique({
    where: { userId: BigInt(userId) },
    include: { settings: true },
  });
  if (!wallet) throw NotFound("Wallet not found");
  if (!wallet.active)
    throw new WalletError("Wallet is locked", "WALLET_LOCKED");
  if (!wallet.settings?.isSecure || !wallet.settings.password) {
    throw new WalletError("Transaction PIN not set", "INVALID_PIN");
  }
  const ok = await bcrypt.compare(pin, wallet.settings.password);
  if (!ok) throw new WalletError("Invalid transaction PIN", "INVALID_PIN");
  return wallet;
}

async function fullName(userId: number): Promise<string> {
  const rec = await prisma.userRecord.findUnique({
    where: { userId: BigInt(userId) },
  });
  return rec ? `${rec.firstName} ${rec.lastName}` : "User";
}

async function auditCard(
  cardId: string,
  userId: number,
  action: string,
  oldValue: string | null,
  newValue: string | null,
  req?: Request,
  reason?: string,
) {
  void prisma.cardAuditLog
    .create({
      data: {
        cardId,
        userId: String(userId),
        action,
        oldValue,
        newValue,
        changedBy: `USER:${userId}`,
        ipAddress: (req?.headers["x-forwarded-for"] as string) ?? null,
        userAgent: (req?.headers["user-agent"] as string)?.slice(0, 255) ?? null,
        reason,
      },
    })
    .catch((e) => console.error("[card-audit]", (e as Error).message));
}

export interface MaskedCard {
  cardId: string;
  cardHolderName: string;
  cardType: string | null;
  status: string;
  currency: string;
  balance: string;
  maskedCardNumber: string | null;
  firstFour: string | null;
  lastFour: string | null;
  bin: string | null;
  expiry: string;
  spendingLimit: string | null;
  limitPeriod: string | null;
  createdAt: Date;
  activatedAt: Date | null;
  frozenAt: Date | null;
  cancelledAt: Date | null;
  userId: number;
}

export function toMasked(card: VirtualCard): MaskedCard {
  return {
    cardId: card.cardId,
    cardHolderName: card.cardHolderName,
    cardType: card.cardType,
    status: card.status,
    currency: card.currency,
    balance: new Decimal(
      (card.balance ?? 0) as unknown as string,
    ).toFixed(2),
    maskedCardNumber: card.maskedCardNumber,
    firstFour: card.firstFour,
    lastFour: card.lastFour,
    bin: card.bin,
    expiry: `${card.expirationMonth}/${card.expirationYear}`,
    spendingLimit:
      card.spendingLimit != null
        ? new Decimal(card.spendingLimit as unknown as string).toFixed(2)
        : null,
    limitPeriod: card.limitPeriod,
    createdAt: card.createdAt,
    activatedAt: card.activatedAt,
    frozenAt: card.frozenAt,
    cancelledAt: card.cancelledAt,
    userId: Number(card.userId),
  };
}

export interface FullCard extends MaskedCard {
  cardNumber: string;
  cvv: string;
}

export function toFull(card: VirtualCard): FullCard {
  return { ...toMasked(card), cardNumber: card.cardNumber, cvv: card.cvv };
}

export async function findCard(cardId: string): Promise<VirtualCard> {
  const card = await prisma.virtualCard.findUnique({
    where: { cardId },
  });
  if (!card) throw NotFound("Card not found");
  return card;
}

export function assertCardOwnerOrAdmin(
  card: VirtualCard,
  userId: number,
  role: string,
) {
  const isOwner = Number(card.userId) === userId;
  const isAdmin = ["ADMIN", "SUPER_USER"].includes(role);
  if (!isOwner && !isAdmin)
    throw Forbidden("You can only access your own cards");
  return { isOwner, isAdmin };
}

// -- Issue ------------------------------------------------------

export async function issueCard(
  userId: number,
  input: z.infer<typeof issueCardSchema>,
  req?: Request,
) {
  const code = input.currency.trim().toUpperCase();

  const currency = await prisma.supportedCurrency.findUnique({
    where: { code },
  });
  if (!currency || !currency.active)
    throw new WalletError(`Currency ${code} is not supported`, "INVALID_CURRENCY");

  const feeConfig = await prisma.cardFeeConfig.findUnique({
    where: { currencyCode_cardType: { currencyCode: code, cardType: input.cardType } },
  });
  const fee = new Decimal(
    (feeConfig?.feeAmount ?? new Decimal(100)) as unknown as string,
  );
  if (feeConfig && !feeConfig.active)
    throw new WalletError("Card issuance is currently unavailable for this type", "CARD_TYPE_UNAVAILABLE");

  const idem = input.idempotencyKey ?? newReference("CARDIDEM");
  const existing = await prisma.transaction.findUnique({
    where: { idempotencyKey: idem },
  });
  if (existing) {
    return {
      success: true,
      message: "Duplicate request (idempotent)",
      data: { transactionId: existing.transactionId },
    };
  }

  const debit = await debitWallet(userId, code, fee);

  try {
    const cardNumber = await generateUniqueCardNumber();
    const lastFour = cardNumber.slice(-4);
    const firstFour = cardNumber.slice(0, 4);
    const expires = new Date();
    expires.setFullYear(expires.getFullYear() + 3);
    const expirationMonth = String(expires.getMonth() + 1).padStart(2, "0");
    const expirationYear = String(expires.getFullYear());
    const holder = input.cardHolderName ?? (await fullName(userId));

    const card = await prisma.virtualCard.create({
      data: {
        cardId: randomUUID(),
        userId: BigInt(userId),
        cardNumber,
        cardHolderName: holder,
        expirationMonth,
        expirationYear,
        cvv: randDigits(3),
        status: "ACTIVE",
        cardType: input.cardType,
        cardPlan: input.cardType,
        currency: code,
        balance: new Decimal(0),
        maskedCardNumber: `****-****-****-${lastFour}`,
        firstFour,
        lastFour,
        bin: CARD_BIN,
        hashedCardNumber: null,
        expiresAt: expires,
        activatedAt: new Date(),
        allowInternational: true,
        allowOnline: true,
        allowAtm: true,
        allowContactless: true,
      },
    });

    await prisma.cardControl.create({
      data: {
        cardId: card.cardId,
        allowInternational: true,
        allowOnline: true,
        allowAtm: true,
        allowContactless: true,
        allowChip: true,
        allowSwipe: true,
      },
    });

    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    await prisma.cardLimit.create({
      data: {
        cardId: card.cardId,
        maxTransactionAmount: new Decimal(50000),
        minTransactionAmount: new Decimal(100),
        dailyLimit: new Decimal(50000),
        dailySpent: new Decimal(0),
        dailyResetAt: midnight,
        monthlyLimit: new Decimal(200000),
        monthlySpent: new Decimal(0),
        monthlyResetAt: new Date(
          midnight.getFullYear(),
          midnight.getMonth() + 1,
          1,
        ),
      },
    });

    await recordTransaction({
      userId,
      walletId: debit.walletId,
      txnId: newTxnId(),
      idempotencyKey: idem,
      type: "CARD_ISSUANCE",
      debitCredit: "DEBIT",
      channel: "CARD",
      status: "DELIVERED",
      grossAmount: fee,
      netAmount: fee,
      previousBalance: debit.previous,
      runningBalance: debit.current,
      currency: code,
      currencySymbol: currency.symbol,
      accountHolder: holder,
      description: `CARD ISSUANCE FEE (${input.cardType}) - ${card.maskedCardNumber}`,
      reference: newReference("CARD"),
      ipAddress: (req?.headers["x-forwarded-for"] as string) ?? null,
      userAgent: (req?.headers["user-agent"] as string) ?? null,
    });

    await auditCard(card.cardId, userId, "CARD_ISSUED", null, card.status, req);
    void recordActivity(userId, code, fee, "CARD_ISSUANCE");

    return {
      success: true,
      message: `Card issued successfully. Issuance fee ${code} ${fee.toFixed(2)} charged.`,
      data: toFull(card),
    };
  } catch (e) {
    await creditWallet(userId, code, fee).catch(() => undefined);
    throw e;
  }
}

// -- Queries ---------------------------------------------------

export async function listForUser(userId: number, onlyActive = false) {
  const rows = await prisma.virtualCard.findMany({
    where: {
      userId: BigInt(userId),
      deletedAt: null,
      ...(onlyActive ? { status: { in: ["ACTIVE", "FROZEN"] } } : {}),
    },
    orderBy: { id: "desc" },
  });
  return rows.map(toMasked);
}

export async function paginatedForUser(
  userId: number,
  page: number,
  limit: number,
) {
  const skip = (page - 1) * limit;
  const [rows, total] = await Promise.all([
    prisma.virtualCard.findMany({
      where: { userId: BigInt(userId), deletedAt: null },
      orderBy: { id: "desc" },
      skip,
      take: limit,
    }),
    prisma.virtualCard.count({
      where: { userId: BigInt(userId), deletedAt: null },
    }),
  ]);
  return {
    page,
    limit,
    total,
    pages: Math.ceil(total / limit) || 1,
    items: rows.map(toMasked),
  };
}

export async function countForUser(userId: number) {
  const [total, active] = await Promise.all([
    prisma.virtualCard.count({
      where: { userId: BigInt(userId), deletedAt: null },
    }),
    prisma.virtualCard.count({
      where: { userId: BigInt(userId), deletedAt: null, status: "ACTIVE" },
    }),
  ]);
  return { total, active };
}

// -- Updates ---------------------------------------------------

export async function updateLimits(
  userId: number,
  role: string,
  cardId: string,
  input: z.infer<typeof updateCardSchema>,
  req?: Request,
) {
  const card = await findCard(cardId);
  assertCardOwnerOrAdmin(card, userId, role);
  const data: {
    spendingLimit?: Decimal;
    limitPeriod?: string;
    limitResetDate?: Date;
  } = {};
  if (input.spendingLimit !== undefined) {
    if (input.spendingLimit.lte(0))
      throw BadRequest("Spending limit must be positive", "INVALID_AMOUNT");
    data.spendingLimit = input.spendingLimit.toDecimalPlaces(2);
  }
  if (input.limitPeriod !== undefined) {
    data.limitPeriod = input.limitPeriod;
    const reset = new Date();
    if (input.limitPeriod === "DAILY") reset.setHours(24, 0, 0, 0);
    else if (input.limitPeriod === "WEEKLY")
      reset.setDate(reset.getDate() + (7 - reset.getDay()));
    else reset.setMonth(reset.getMonth() + 1, 1);
    data.limitResetDate = reset;
  }
  const updated = await prisma.virtualCard.update({
    where: { id: card.id },
    data,
  });
  await auditCard(
    cardId,
    userId,
    "LIMIT_UPDATED",
    `limit=${String(card.spendingLimit ?? "none")}/${card.limitPeriod ?? "none"}`,
    `limit=${String(updated.spendingLimit ?? "none")}/${updated.limitPeriod ?? "none"}`,
    req,
  );
  return {
    success: true,
    message: "Card spending limit updated",
    data: toMasked(updated),
  };
}

export async function setStatus(
  userId: number,
  role: string,
  cardId: string,
  input: z.infer<typeof statusSchema>,
  req?: Request,
) {
  const card = await findCard(cardId);
  const { isOwner, isAdmin } = assertCardOwnerOrAdmin(card, userId, role);
  if (!isOwner && !isAdmin)
    throw Forbidden("You can only manage your own cards");

  if (card.status === "CANCELLED")
    throw new WalletError("Card is already cancelled", "CARD_CANCELLED");
  if (card.status === input.status)
    throw new WalletError(`Card is already ${input.status}`, "CARD_STATE_UNCHANGED");

  const now = new Date();
  const updated = await prisma.virtualCard.update({
    where: { id: card.id },
    data: {
      status: input.status,
      ...(input.status === "FROZEN" ? { frozenAt: now } : {}),
      ...(input.status === "ACTIVE"
        ? { frozenAt: null }
        : {}),
      ...(input.status === "CANCELLED" ? { cancelledAt: now } : {}),
    },
  });

  await auditCard(
    cardId,
    userId,
    input.status === "FROZEN"
      ? "CARD_FROZEN"
      : input.status === "ACTIVE"
        ? "CARD_UNFROZEN"
        : "CARD_CANCELLED",
    card.status,
    input.status,
    req,
    input.reason,
  );

  return {
    success: true,
    message: `Card ${input.status === "ACTIVE" ? "unfrozen/activated" : input.status.toLowerCase()}`,
    data: toMasked(updated),
  };
}

// -- Funding ---------------------------------------------------

export async function fundCard(
  userId: number,
  cardId: string,
  input: z.infer<typeof fundCardSchema>,
  req?: Request,
) {
  const card = await findCard(cardId);
  if (Number(card.userId) !== userId)
    throw Forbidden("You can only fund your own cards");
  if (card.status !== "ACTIVE")
    throw new WalletError(`Card is ${card.status} and cannot be funded`, "CARD_UNAVAILABLE");
  if (input.amount.lte(0))
    throw BadRequest("Amount must be positive", "INVALID_AMOUNT");
  if (input.amount.lt(100))
    throw BadRequest("Minimum funding amount is 100", "INVALID_AMOUNT");

  await verifyPin(userId, input.transactionPin);

  const existing = await prisma.transaction.findUnique({
    where: { idempotencyKey: input.idempotencyKey },
  });
  if (existing) {
    return {
      success: true,
      message: "Duplicate request (idempotent)",
      data: { transactionId: existing.transactionId },
    };
  }

  const currency = await prisma.supportedCurrency.findUnique({
    where: { code: card.currency },
  });

  const debit = await debitWallet(userId, card.currency, input.amount);

  try {
    const current = new Decimal((card.balance ?? 0) as unknown as string);
    const updated = await prisma.virtualCard.update({
      where: { id: card.id },
      data: { balance: current.plus(input.amount).toDecimalPlaces(2) },
    });

    await recordTransaction({
      userId,
      walletId: debit.walletId,
      txnId: newTxnId(),
      idempotencyKey: input.idempotencyKey,
      type: "CARD_FUNDING",
      debitCredit: "DEBIT",
      channel: "CARD",
      status: "DELIVERED",
      grossAmount: input.amount,
      netAmount: input.amount,
      previousBalance: debit.previous,
      runningBalance: debit.current,
      currency: card.currency,
      currencySymbol: currency?.symbol,
      accountHolder: card.cardHolderName,
      description: `CARD FUNDING - ${card.maskedCardNumber}`,
      reference: newReference("CARDFUND"),
      ipAddress: (req?.headers["x-forwarded-for"] as string) ?? null,
      userAgent: (req?.headers["user-agent"] as string) ?? null,
    });

    await auditCard(
      cardId,
      userId,
      "CARD_FUNDED",
      current.toFixed(2),
      new Decimal(updated.balance as unknown as string).toFixed(2),
      req,
    );
    void recordActivity(userId, card.currency, input.amount, "CARD_FUNDING");

    return {
      success: true,
      message: `Card funded with ${card.currency} ${input.amount.toFixed(2)}`,
      data: toMasked(updated),
    };
  } catch (e) {
    await creditWallet(userId, card.currency, input.amount).catch(
      () => undefined,
    );
    throw e;
  }
}

// -- Soft delete -----------------------------------------------

export async function softDelete(
  userId: number,
  role: string,
  cardId: string,
  req?: Request,
) {
  const card = await findCard(cardId);
  assertCardOwnerOrAdmin(card, userId, role);
  if (card.deletedAt)
    throw new WalletError("Card is already deleted", "CARD_DELETED");

  const updated = await prisma.virtualCard.update({
    where: { id: card.id },
    data: {
      deletedAt: new Date(),
      ...(card.status !== "CANCELLED" ? { status: "CANCELLED", cancelledAt: new Date() } : {}),
    },
  });
  await auditCard(cardId, userId, "CARD_DELETED", card.status, "DELETED", req);
  return {
    success: true,
    message: "Card deleted",
    data: { cardId, status: updated.status, deletedAt: updated.deletedAt },
  };
}
