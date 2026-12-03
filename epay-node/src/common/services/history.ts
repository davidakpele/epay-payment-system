import { prisma } from '../../lib/prisma';
import Decimal from 'decimal.js';
import { randomUUID } from 'crypto';

/**
 * Mirrors the history port used across the Java services:
 * every money movement writes a `transactions` row (with status timeline
 * JSON + txn_status_history entries), a `transaction_history` audit row,
 * and a `transaction_audit_log` entry.
 */

export type TxnStatus =
  | 'INITIATED' | 'PENDING' | 'PROCESSING' | 'AWAITING_GATEWAY'
  | 'DELIVERED' | 'SETTLED' | 'COMPLETED'
  | 'FAILED' | 'CANCELLED' | 'REVERSED';

const STATUS_ORDER: TxnStatus[] = ['INITIATED', 'PENDING', 'PROCESSING', 'AWAITING_GATEWAY', 'DELIVERED', 'SETTLED', 'COMPLETED'];

export function newTxnId(): string {
  return 'TXN-' + Date.now().toString(36).toUpperCase() + '-' + randomUUID().slice(0, 8).toUpperCase();
}

export function newReference(prefix = 'EPAY'): string {
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 6).toUpperCase()}`;
}

export interface RecordTxnInput {
  userId: number;
  walletId?: number | null;
  txnId?: string;
  idempotencyKey?: string | null;
  type: string;              // e.g. TRANSFER_DEBIT, DEPOSIT, BILL_PAYMENT
  debitCredit: 'DEBIT' | 'CREDIT';
  channel: string;           // INTERNAL, PAYSTACK, FLUTTERWAVE, BILL, CARD ...
  status: TxnStatus;
  grossAmount: Decimal;
  feeAmount?: Decimal;
  netAmount?: Decimal;
  previousBalance?: Decimal | null;
  runningBalance?: Decimal | null;
  currency: string;
  currencySymbol?: string;
  accountHolder?: string;
  description?: string;
  counterpartyName?: string | null;
  counterpartyUserId?: number | null;
  counterpartyWalletId?: number | null;
  reference?: string | null;
  failureReason?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export async function recordTransaction(input: RecordTxnInput) {
  const txnId = input.txnId ?? newTxnId();
  const now = new Date();
  const fee = input.feeAmount ?? new Decimal(0);
  const net = input.netAmount ?? input.grossAmount.minus(fee);

  const timeline = [
    { status: input.status, actor: input.accountHolder ?? 'SYSTEM', message: `Entered ${input.status}`, at: now.toISOString() },
  ];

  // Idempotency: if a row with this key exists, return it untouched.
  if (input.idempotencyKey) {
    const existing = await prisma.transaction.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
    if (existing) return existing;
  }

  const txn = await prisma.transaction.create({
    data: {
      transactionId: txnId,
      reference: input.reference ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      userId: BigInt(input.userId),
      walletId: input.walletId != null ? BigInt(input.walletId) : null,
      accountHolder: input.accountHolder?.slice(0, 200),
      counterpartyUserId: input.counterpartyUserId != null ? BigInt(input.counterpartyUserId) : null,
      counterpartyWalletId: input.counterpartyWalletId != null ? BigInt(input.counterpartyWalletId) : null,
      counterpartyAccountHolder: input.counterpartyName?.slice(0, 200) ?? null,
      transactionType: input.type,
      debitCredit: input.debitCredit,
      channel: input.channel,
      grossAmount: input.grossAmount.toDP(8),
      feeAmount: fee.toDP(8),
      taxAmount: new Decimal(0).toDP(8),
      netAmount: net.toDP(8),
      previousBalance: input.previousBalance?.toDP(8),
      availableBalance: input.runningBalance?.toDP(8),
      runningBalance: input.runningBalance?.toDP(8),
      currency: input.currency,
      currencySymbol: input.currencySymbol,
      currentStatus: input.status,
      statusTimeline: JSON.stringify(timeline),
      description: input.description?.slice(0, 500),
      failureReason: input.failureReason?.slice(0, 500) ?? null,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent?.slice(0, 500) ?? null,
      completedAt: ['DELIVERED', 'SETTLED', 'FAILED', 'CANCELLED', 'REVERSED', 'COMPLETED'].includes(input.status) ? now : null,
    },
  });

  await prisma.txnStatusHistory.create({
    data: {
      transactionId: txnId,
      status: input.status,
      visitedAt: now,
      actor: input.accountHolder ?? 'SYSTEM',
      message: `Entered ${input.status}`,
      sortOrder: 0,
    },
  });

  await prisma.transactionHistory.create({
    data: {
      transactionId: txnId,
      userId: BigInt(input.userId),
      walletId: input.walletId != null ? BigInt(input.walletId) : null,
      accountHolder: input.accountHolder,
      reference: input.reference ?? null,
      gatewayReference: null,
      transactionType: input.type,
      debitCredit: input.debitCredit,
      channel: input.channel,
      status: input.status,
      description: input.description?.slice(0, 500),
      grossAmount: input.grossAmount.toDP(8),
      feeAmount: fee.toDP(8),
      netAmount: net.toDP(8),
      previousBalance: input.previousBalance?.toDP(8),
      availableBalance: input.runningBalance?.toDP(8),
      runningBalance: input.runningBalance?.toDP(8),
      currencyType: input.currency,
      currencySymbol: input.currencySymbol,
      counterpartyUserId: input.counterpartyUserId != null ? BigInt(input.counterpartyUserId) : null,
      counterpartyWalletId: input.counterpartyWalletId != null ? BigInt(input.counterpartyWalletId) : null,
      counterpartyAccountHolder: input.counterpartyName,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent?.slice(0, 500),
      completedAt: ['DELIVERED', 'SETTLED', 'FAILED', 'CANCELLED', 'REVERSED', 'COMPLETED'].includes(input.status) ? now : null,
      idempotencyKey: input.idempotencyKey,
    },
  });

  await prisma.transactionAuditLog.create({
    data: {
      transactionId: txnId,
      action: 'CREATE',
      performedBy: input.accountHolder ?? 'SYSTEM',
      newStatus: input.status,
      ipAddress: input.ipAddress,
      metadata: JSON.stringify({ type: input.type, channel: input.channel }),
    },
  });

  return txn;
}

/** Advance a transaction's status through the state machine. */
export async function advanceTransaction(
  txnId: string,
  newStatus: TxnStatus,
  actor = 'SYSTEM',
  message?: string,
  failureReason?: string
) {
  const txn = await prisma.transaction.findUnique({ where: { transactionId: txnId } });
  if (!txn) return null;

  const timeline = JSON.parse(txn.statusTimeline ?? '[]') as Array<{ status: string; at: string; actor: string; message?: string }>;
  timeline.push({ status: newStatus, actor, message: message ?? `Moved to ${newStatus}`, at: new Date().toISOString() });

  const updated = await prisma.transaction.update({
    where: { transactionId: txnId },
    data: {
      currentStatus: newStatus,
      statusTimeline: JSON.stringify(timeline),
      failureReason: failureReason?.slice(0, 500) ?? txn.failureReason,
      completedAt: ['DELIVERED', 'SETTLED', 'FAILED', 'CANCELLED', 'REVERSED', 'COMPLETED'].includes(newStatus) ? new Date() : null,
    },
  });

  await prisma.txnStatusHistory.create({
    data: {
      transactionId: txnId,
      status: newStatus,
      visitedAt: new Date(),
      actor,
      message: message ?? `Moved to ${newStatus}`,
      sortOrder: timeline.length - 1,
    },
  });

  await prisma.transactionAuditLog.create({
    data: {
      transactionId: txnId,
      action: 'STATUS_CHANGE',
      performedBy: actor,
      previousStatus: txn.currentStatus,
      newStatus,
      reason: message,
    },
  });

  return updated;
}

export function statusRank(s: string): number {
  return STATUS_ORDER.indexOf(s as TxnStatus);
}
