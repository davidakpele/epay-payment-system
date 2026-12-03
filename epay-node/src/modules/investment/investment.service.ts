import { prisma } from "../../lib/prisma";
import bcrypt from "bcryptjs";
import Decimal from "decimal.js";
import { z } from "zod";
import { BadRequest, NotFound, WalletError } from "../../common/errors";
import {
  debitWallet,
  creditWallet,
} from "../../common/services/wallet-core";
import {
  recordTransaction,
  newTxnId,
  newReference,
} from "../../common/services/history";
import { recordActivity } from "../../common/services/maintenance-usage";
import type { Request } from "express";

// -- Static plan catalog (mirrors the Java InvestmentPlan enum) --

export interface InvestmentPlan {
  id: string;
  name: string;
  durationDays: number;
  returnRate: number; // percent
}

export const INVESTMENT_PLANS: InvestmentPlan[] = [
  { id: "FIXED-30", name: "Fixed 30 days", durationDays: 30, returnRate: 5.0 },
  { id: "FIXED-90", name: "Fixed 90 days", durationDays: 90, returnRate: 12.5 },
  { id: "FIXED-180", name: "Fixed 180 days", durationDays: 180, returnRate: 22.0 },
  { id: "FIXED-365", name: "Fixed 365 days", durationDays: 365, returnRate: 45.0 },
];

export function findPlan(planId: string): InvestmentPlan {
  const plan = INVESTMENT_PLANS.find((p) => p.id === planId?.toUpperCase());
  if (!plan) throw BadRequest(`Unknown investment plan: ${planId}`, "INVALID_PLAN");
  return plan;
}

// -- Schemas ---------------------------------------------------

const money = z
  .string()
  .or(z.number())
  .transform((v) => new Decimal(String(v)));

export const calculateSchema = z.object({
  amount: money,
  planId: z.string().min(3),
});

export const createSchema = z.object({
  amount: money,
  planId: z.string().min(3),
  currency: z.string().min(2).max(10),
  transactionPin: z.string().min(4).max(6),
  idempotencyKey: z.string().min(8).max(100),
});

// -- Helpers ---------------------------------------------------

function computePayout(principal: Decimal, plan: InvestmentPlan) {
  const expectedProfit = principal
    .times(plan.returnRate)
    .dividedBy(100)
    .toDecimalPlaces(2);
  const totalPayout = principal.plus(expectedProfit);
  return { expectedProfit, totalPayout };
}

function maturityFrom(plan: InvestmentPlan) {
  return new Date(Date.now() + plan.durationDays * 24 * 60 * 60 * 1000);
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

export interface SerializedInvestment {
  id: number;
  userId: number;
  walletId: number;
  currency: string;
  planId: string | null;
  principal: string;
  returnRate: string | null;
  expectedProfit: string | null;
  totalPayout: string | null;
  durationDays: number | null;
  startDate: Date;
  maturityDate: Date;
  status: string;
  paidOutAt: Date | null;
  referenceId: string | null;
  daysToMaturity: number;
}

export function serializeInvestment(
  inv: {
    id: bigint;
    userId: bigint;
    walletId: bigint;
    currencyCode: string;
    principal: Decimal;
    returnRate: Decimal | null;
    expectedProfit: Decimal | null;
    totalPayout: Decimal | null;
    durationDays: number | null;
    startDate: Date;
    maturityDate: Date;
    status: string;
    paidOutAt: Date | null;
    referenceId: string | null;
  } & { planId?: string | null },
): SerializedInvestment {
  const days = Math.ceil(
    (inv.maturityDate.getTime() - Date.now()) / (24 * 60 * 60 * 1000),
  );
  return {
    id: Number(inv.id),
    userId: Number(inv.userId),
    walletId: Number(inv.walletId),
    currency: inv.currencyCode,
    planId: (inv as { planId?: string | null }).planId ?? null,
    principal: String(inv.principal),
    returnRate: inv.returnRate != null ? String(inv.returnRate) : null,
    expectedProfit:
      inv.expectedProfit != null ? String(inv.expectedProfit) : null,
    totalPayout: inv.totalPayout != null ? String(inv.totalPayout) : null,
    durationDays: inv.durationDays,
    startDate: inv.startDate,
    maturityDate: inv.maturityDate,
    status: inv.status,
    paidOutAt: inv.paidOutAt,
    referenceId: inv.referenceId,
    daysToMaturity: Math.max(0, days),
  };
}

// -- Calculate -------------------------------------------------

export async function calculate(input: z.infer<typeof calculateSchema>) {
  const plan = findPlan(input.planId);
  if (input.amount.lte(0))
    throw BadRequest("Amount must be positive", "INVALID_AMOUNT");

  const { expectedProfit, totalPayout } = computePayout(input.amount, plan);
  return {
    success: true,
    message: "Investment projection computed",
    data: {
      planId: plan.id,
      principal: input.amount.toFixed(2),
      returnRate: plan.returnRate,
      expectedProfit: expectedProfit.toFixed(2),
      totalPayout: totalPayout.toFixed(2),
      maturityDate: maturityFrom(plan).toISOString(),
    },
  };
}

// -- Create ----------------------------------------------------

export async function createInvestment(
  userId: number,
  input: z.infer<typeof createSchema>,
  req?: Request,
) {
  const code = input.currency.trim().toUpperCase();
  const plan = findPlan(input.planId);
  if (input.amount.lte(0))
    throw BadRequest("Amount must be positive", "INVALID_AMOUNT");
  if (input.amount.lt(100))
    throw BadRequest("Minimum investment amount is 100", "INVALID_AMOUNT");

  const currency = await prisma.supportedCurrency.findUnique({
    where: { code },
  });
  if (!currency || !currency.active)
    throw new WalletError(`Currency ${code} is not supported`, "INVALID_CURRENCY");

  await verifyPin(userId, input.transactionPin);

  const existing = await prisma.transaction.findUnique({
    where: { idempotencyKey: input.idempotencyKey },
  });
  if (existing) {
    const inv = await prisma.investment.findFirst({
      where: { userId: BigInt(userId), referenceId: existing.reference },
    });
    return {
      success: true,
      message: "Duplicate request (idempotent)",
      data: inv
        ? serializeInvestment({ ...inv, planId: plan.id })
        : { transactionId: existing.transactionId },
    };
  }

  const { expectedProfit, totalPayout } = computePayout(input.amount, plan);
  const maturityDate = maturityFrom(plan);
  const reference = newReference("INV");

  const debit = await debitWallet(userId, code, input.amount);
  const walletId = debit.walletId;

  try {
    const created = await prisma.investment.create({
      data: {
        userId: BigInt(userId),
        walletId: BigInt(walletId),
        currencyCode: code,
        principal: input.amount,
        returnRate: new Decimal(plan.returnRate),
        expectedProfit,
        totalPayout,
        duration: `${plan.durationDays} DAYS`,
        durationDays: plan.durationDays,
        startDate: new Date(),
        maturityDate,
        status: "ACTIVE",
        referenceId: reference,
      },
    });

    const name = await fullName(userId);

    await recordTransaction({
      userId,
      walletId,
      txnId: newTxnId(),
      idempotencyKey: input.idempotencyKey,
      type: "INVESTMENT_DEBIT",
      debitCredit: "DEBIT",
      channel: "INTERNAL",
      status: "DELIVERED",
      grossAmount: input.amount,
      netAmount: input.amount,
      previousBalance: debit.previous,
      runningBalance: debit.current,
      currency: code,
      currencySymbol: currency.symbol,
      accountHolder: name,
      description: `INVESTMENT ${plan.id} ${plan.durationDays} DAYS @ ${plan.returnRate}%`,
      reference,
      ipAddress: (req?.headers["x-forwarded-for"] as string) ?? null,
      userAgent: (req?.headers["user-agent"] as string) ?? null,
    });

    void recordActivity(userId, code, input.amount, "INVESTMENT_DEBIT");

    return {
      success: true,
      message: `Investment of ${code} ${input.amount.toFixed(2)} created on the ${plan.name} plan`,
      data: serializeInvestment({ ...created, planId: plan.id }),
    };
  } catch (e) {
    // compensate the wallet debit if anything after it failed
    await creditWallet(userId, code, input.amount).catch(() => undefined);
    throw e;
  }
}

// -- Queries ---------------------------------------------------

export async function listForUser(userId: number) {
  const rows = await prisma.investment.findMany({
    where: { userId: BigInt(userId) },
    orderBy: { id: "desc" },
  });
  const planOf = (r: (typeof rows)[number]) => {
    const p = INVESTMENT_PLANS.find(
      (x) => x.durationDays === (r.durationDays ?? 0),
    );
    return p?.id ?? null;
  };
  return {
    success: true,
    message: `${rows.length} investment(s) found`,
    data: rows.map((r) =>
      serializeInvestment({ ...r, planId: planOf(r) }),
    ),
  };
}

export async function getById(invId: number) {
  const inv = await prisma.investment.findUnique({
    where: { id: BigInt(invId) },
  });
  if (!inv) throw NotFound("Investment not found");
  const plan = INVESTMENT_PLANS.find(
    (x) => x.durationDays === (inv.durationDays ?? 0),
  );
  return { inv, planId: plan?.id ?? null };
}

// -- Mature / payout -------------------------------------------

export async function mature(userId: number, invId: number) {
  const { inv } = await getById(invId);
  if (Number(inv.userId) !== userId)
    throw new WalletError("You can only mature your own investments", "FORBIDDEN");
  if (inv.status !== "ACTIVE")
    throw BadRequest(`Investment is ${inv.status}, not ACTIVE`, "INVALID_STATE");
  if (inv.maturityDate.getTime() > Date.now())
    throw BadRequest("Investment has not matured yet", "NOT_MATURED");

  const payout = new Decimal(
    (inv.totalPayout ?? inv.principal) as unknown as string,
  );
  const profit = new Decimal(
    (inv.expectedProfit ?? 0) as unknown as string,
  );

  const credit = await creditWallet(userId, inv.currencyCode, payout);

  await prisma.investment.update({
    where: { id: inv.id },
    data: { status: "MATURED", paidOutAt: new Date() },
  });

  const currency = await prisma.supportedCurrency.findUnique({
    where: { code: inv.currencyCode },
  });

  await recordTransaction({
    userId,
    walletId: credit.walletId,
    txnId: newTxnId(),
    type: "INVESTMENT_CREDIT",
    debitCredit: "CREDIT",
    channel: "INTERNAL",
    status: "DELIVERED",
    grossAmount: payout,
    netAmount: payout,
    previousBalance: credit.previous,
    runningBalance: credit.current,
    currency: inv.currencyCode,
    currencySymbol: currency?.symbol,
    accountHolder: await fullName(userId),
    description: `INVESTMENT MATURITY PAYOUT (profit ${profit.toFixed(2)})`,
    reference: inv.referenceId ?? newReference("INV"),
  });

  return {
    success: true,
    message: `Investment matured. ${inv.currencyCode} ${payout.toFixed(2)} credited to your wallet`,
    data: {
      investmentId: Number(inv.id),
      principal: String(inv.principal),
      expectedProfit: profit.toFixed(2),
      totalPayout: payout.toFixed(2),
      newBalance: credit.current.toFixed(2),
    },
  };
}
