import { prisma } from "../../lib/prisma";
import Decimal from "decimal.js";
import { z } from "zod";
import { BadRequest, NotFound, Forbidden } from "../../common/errors";
import type {
  Transaction,
  TxnStatusHistory,
  TransactionAuditLog,
  Prisma,
} from '../../generated/prisma/client.js';

export const ADMIN_ROLES = ["ADMIN", "SUPER_USER"];
export const STAFF_ROLES = ["ADMIN", "SUPER_USER", "CUSTOMER_SERVICE"];

// -- Query schemas ---------------------------------------------

export const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
  userId: z.coerce.number().int().positive().optional(),
  type: z.string().min(2).max(50).optional(),
  status: z.string().min(2).max(30).optional(),
  currency: z.string().min(2).max(10).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  search: z.string().min(1).max(100).optional(),
});

export const filterQuerySchema = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  type: z.string().min(2).max(50).optional(),
  status: z.string().min(2).max(30).optional(),
});

// -- Serialization ---------------------------------------------

export interface SerializedTxn {
  id: number;
  transactionId: string;
  reference: string | null;
  userId: number;
  walletId: number | null;
  accountHolder: string | null;
  counterpartyUserId: number | null;
  counterpartyAccountHolder: string | null;
  transactionType: string;
  debitCredit: string;
  channel: string | null;
  grossAmount: string;
  feeAmount: string | null;
  netAmount: string | null;
  previousBalance: string | null;
  runningBalance: string | null;
  currency: string;
  currencySymbol: string | null;
  currentStatus: string;
  description: string | null;
  failureReason: string | null;
  ipAddress: string | null;
  publishAccess: boolean;
  completedAt: Date | null;
  createdAt: Date;
}

export function serializeTxn(t: Transaction): SerializedTxn {
  return {
    id: Number(t.id),
    transactionId: t.transactionId,
    reference: t.reference,
    userId: Number(t.userId),
    walletId: t.walletId != null ? Number(t.walletId) : null,
    accountHolder: t.accountHolder,
    counterpartyUserId:
      t.counterpartyUserId != null ? Number(t.counterpartyUserId) : null,
    counterpartyAccountHolder: t.counterpartyAccountHolder,
    transactionType: t.transactionType,
    debitCredit: t.debitCredit,
    channel: t.channel,
    grossAmount: new Decimal(t.grossAmount as unknown as string).toFixed(2),
    feeAmount:
      t.feeAmount != null
        ? new Decimal(t.feeAmount as unknown as string).toFixed(2)
        : null,
    netAmount:
      t.netAmount != null
        ? new Decimal(t.netAmount as unknown as string).toFixed(2)
        : null,
    previousBalance:
      t.previousBalance != null
        ? new Decimal(t.previousBalance as unknown as string).toFixed(2)
        : null,
    runningBalance:
      t.runningBalance != null
        ? new Decimal(t.runningBalance as unknown as string).toFixed(2)
        : null,
    currency: t.currency,
    currencySymbol: t.currencySymbol,
    currentStatus: t.currentStatus,
    description: t.description,
    failureReason: t.failureReason,
    ipAddress: t.ipAddress,
    publishAccess: t.publishAccess,
    completedAt: t.completedAt,
    createdAt: t.createdAt,
  };
}

function dateRange(from?: Date, to?: Date) {
  if (!from && !to) return {};
  return {
    createdAt: {
      ...(from ? { gte: from } : {}),
      ...(to ? { lte: to } : {}),
    },
  };
}

// -- List ------------------------------------------------------

export async function listTransactions(
  viewer: { userId: number; role: string },
  q: z.infer<typeof listQuerySchema>,
) {
  const isStaff = STAFF_ROLES.includes(viewer.role);
  const targetUserId = isStaff ? (q.userId ?? null) : viewer.userId;

  const where: Prisma.TransactionWhereInput = {
    ...(targetUserId != null ? { userId: BigInt(targetUserId) } : {}),
    ...(q.type ? { transactionType: q.type.toUpperCase() } : {}),
    ...(q.status ? { currentStatus: q.status.toUpperCase() } : {}),
    ...(q.currency ? { currency: q.currency.toUpperCase() } : {}),
    ...dateRange(q.from, q.to),
    ...(isStaff ? {} : { publishAccess: true }),
  };
  if (q.search) {
    where.OR = [
      { transactionId: { contains: q.search, mode: "insensitive" } },
      { reference: { contains: q.search, mode: "insensitive" } },
      { accountHolder: { contains: q.search, mode: "insensitive" } },
      {
        counterpartyAccountHolder: { contains: q.search, mode: "insensitive" },
      },
      { description: { contains: q.search, mode: "insensitive" } },
    ];
  }

  const skip = (q.page - 1) * q.limit;
  const [rows, total] = await Promise.all([
    prisma.transaction.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip,
      take: q.limit,
    }),
    prisma.transaction.count({ where }),
  ]);

  return {
    page: q.page,
    limit: q.limit,
    total,
    pages: Math.ceil(total / q.limit) || 1,
    items: rows.map(serializeTxn),
  };
}

// -- Single lookup ---------------------------------------------

export async function findTxn(transactionId: string): Promise<Transaction> {
  const txn = await prisma.transaction.findUnique({
    where: { transactionId },
  });
  if (!txn) throw NotFound("Transaction not found");
  return txn;
}

export function assertTxnOwnerOrAdmin(
  txn: Transaction,
  viewer: { userId: number; role: string },
) {
  if (
    Number(txn.userId) !== viewer.userId &&
    !ADMIN_ROLES.includes(viewer.role)
  ) {
    throw Forbidden("You can only view your own transactions");
  }
}

// -- Timeline --------------------------------------------------

export async function getTimeline(transactionId: string) {
  const txn = await findTxn(transactionId);
  let parsed: unknown[] = [];
  try {
    parsed = JSON.parse(txn.statusTimeline ?? "[]") as unknown[];
  } catch {
    parsed = [];
  }
  const rows: TxnStatusHistory[] = await prisma.txnStatusHistory.findMany({
    where: { transactionId },
    orderBy: [{ sortOrder: "asc" }, { visitedAt: "asc" }],
  });
  return {
    transactionId,
    currentStatus: txn.currentStatus,
    timeline: parsed,
    statusHistory: rows.map((r) => ({
      status: r.status,
      visitedAt: r.visitedAt,
      actor: r.actor,
      message: r.message,
      sortOrder: r.sortOrder,
    })),
  };
}

// -- Summary ---------------------------------------------------

export async function summaryFor(userId: number) {
  const where = { userId: BigInt(userId), publishAccess: true };

  const [debits, credits, groups] = await Promise.all([
    prisma.transaction.aggregate({
      where: { ...where, debitCredit: "DEBIT" },
      _count: { _all: true },
      _sum: { grossAmount: true },
    }),
    prisma.transaction.aggregate({
      where: { ...where, debitCredit: "CREDIT" },
      _count: { _all: true },
      _sum: { grossAmount: true },
    }),
    prisma.transaction.groupBy({
      by: ["currency", "debitCredit"],
      where,
      _count: { _all: true },
      _sum: { grossAmount: true },
    }),
  ]);

  const byCurrency = new Map<
    string,
    {
      currency: string;
      count: number;
      debit: string;
      credit: string;
      _d: Decimal;
      _c: Decimal;
    }
  >();
  for (const g of groups) {
    let entry = byCurrency.get(g.currency);
    if (!entry) {
      entry = {
        currency: g.currency,
        count: 0,
        debit: "0.00",
        credit: "0.00",
        _d: new Decimal(0),
        _c: new Decimal(0),
      };
      byCurrency.set(g.currency, entry);
    }
    entry.count += g._count._all;
    const sum = new Decimal((g._sum.grossAmount ?? 0) as unknown as string);
    if (g.debitCredit === "DEBIT") entry._d = entry._d.plus(sum);
    else entry._c = entry._c.plus(sum);
  }

  return {
    totalCount: (debits._count._all ?? 0) + (credits._count._all ?? 0),
    totalDebit: new Decimal(
      (debits._sum.grossAmount ?? 0) as unknown as string,
    ).toFixed(2),
    totalCredit: new Decimal(
      (credits._sum.grossAmount ?? 0) as unknown as string,
    ).toFixed(2),
    byCurrency: Array.from(byCurrency.values()).map((e) => ({
      currency: e.currency,
      count: e.count,
      debit: e._d.toFixed(2),
      credit: e._c.toFixed(2),
    })),
  };
}

// -- User-scoped queries ---------------------------------------

export async function listForUser(
  userId: number,
  extra?: {
    from?: Date;
    to?: Date;
    type?: string;
    status?: string;
    page?: number;
    limit?: number;
  },
) {
  const page = extra?.page ?? 1;
  const limit = extra?.limit ?? 20;
  const where: Prisma.TransactionWhereInput = {
    userId: BigInt(userId),
    publishAccess: true,
    ...(extra?.type ? { transactionType: extra.type.toUpperCase() } : {}),
    ...(extra?.status ? { currentStatus: extra.status.toUpperCase() } : {}),
    ...dateRange(extra?.from, extra?.to),
  };
  const [rows, total] = await Promise.all([
    prisma.transaction.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.transaction.count({ where }),
  ]);
  return {
    page,
    limit,
    total,
    pages: Math.ceil(total / limit) || 1,
    items: rows.map(serializeTxn),
  };
}

export async function listByType(
  viewer: { userId: number; role: string },
  type: string,
) {
  const where: Prisma.TransactionWhereInput = {
    transactionType: type.toUpperCase(),
    ...(STAFF_ROLES.includes(viewer.role)
      ? {}
      : { userId: BigInt(viewer.userId), publishAccess: true }),
  };
  const rows = await prisma.transaction.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return rows.map(serializeTxn);
}

export async function listByStatus(
  viewer: { userId: number; role: string },
  status: string,
) {
  const where: Prisma.TransactionWhereInput = {
    currentStatus: status.toUpperCase(),
    ...(STAFF_ROLES.includes(viewer.role)
      ? {}
      : { userId: BigInt(viewer.userId), publishAccess: true }),
  };
  const rows = await prisma.transaction.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return rows.map(serializeTxn);
}

// -- Hide / restore -------------------------------------------

export async function hideTransaction(
  viewer: { userId: number; role: string },
  transactionId: string,
) {
  const txn = await findTxn(transactionId);
  if (Number(txn.userId) !== viewer.userId) {
    throw Forbidden("You can only hide your own transactions");
  }
  const updated = await prisma.transaction.update({
    where: { id: txn.id },
    data: { publishAccess: false },
  });
  return {
    success: true,
    message: "Transaction hidden from your history",
    data: {
      transactionId: updated.transactionId,
      publishAccess: updated.publishAccess,
    },
  };
}

export async function restoreTransaction(transactionId: string) {
  const txn = await findTxn(transactionId);
  const updated = await prisma.transaction.update({
    where: { id: txn.id },
    data: { publishAccess: true },
  });
  await prisma.transactionAuditLog.create({
    data: {
      transactionId,
      action: "RESTORE",
      performedBy: "ADMIN",
      newStatus: updated.currentStatus,
      reason: "publishAccess restored",
    },
  });
  return {
    success: true,
    message: "Transaction restored",
    data: {
      transactionId: updated.transactionId,
      publishAccess: updated.publishAccess,
    },
  };
}

// -- Admin queries ---------------------------------------------

export async function listByWallet(walletId: number, page = 1, limit = 20) {
  const where = { walletId: BigInt(walletId) };
  const [rows, total] = await Promise.all([
    prisma.transaction.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.transaction.count({ where }),
  ]);
  return {
    page,
    limit,
    total,
    pages: Math.ceil(total / limit) || 1,
    items: rows.map(serializeTxn),
  };
}

export async function auditFor(transactionId: string) {
  const txn = await prisma.transaction.findUnique({
    where: { transactionId },
  });
  if (!txn) throw NotFound("Transaction not found");
  const rows: TransactionAuditLog[] = await prisma.transactionAuditLog.findMany(
    {
      where: { transactionId },
      orderBy: { createdAt: "asc" },
    },
  );
  return rows.map((r) => ({
    id: Number(r.id),
    transactionId: r.transactionId,
    action: r.action,
    performedBy: r.performedBy,
    previousStatus: r.previousStatus,
    newStatus: r.newStatus,
    reason: r.reason,
    ipAddress: r.ipAddress,
    metadata: r.metadata,
    createdAt: r.createdAt,
  }));
}

export async function listByReference(reference: string) {
  const rows = await prisma.transaction.findMany({
    where: { reference },
    orderBy: { createdAt: "desc" },
  });
  if (rows.length === 0)
    throw NotFound("No transactions found for that reference");
  return rows.map(serializeTxn);
}

export async function listHidden(userId?: number, page = 1, limit = 20) {
  const where = {
    publishAccess: false,
    ...(userId != null ? { userId: BigInt(userId) } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.transaction.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.transaction.count({ where }),
  ]);
  return {
    page,
    limit,
    total,
    pages: Math.ceil(total / limit) || 1,
    items: rows.map(serializeTxn),
  };
}

export async function listAllForUser(userId: number, page = 1, limit = 20) {
  const where = { userId: BigInt(userId) };
  const [rows, total] = await Promise.all([
    prisma.transaction.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.transaction.count({ where }),
  ]);
  return {
    page,
    limit,
    total,
    pages: Math.ceil(total / limit) || 1,
    items: rows.map(serializeTxn),
  };
}

export function parsePage(req: { query: Record<string, unknown> }) {
  const page = Number(req.query.page ?? 1);
  const limit = Number(req.query.limit ?? 20);
  if (!Number.isInteger(page) || page < 1)
    throw BadRequest("Invalid page", "INVALID_PAGE");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw BadRequest("Invalid limit", "INVALID_LIMIT");
  return { page, limit };
}
