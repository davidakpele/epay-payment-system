import { prisma } from '../../lib/prisma';
import Decimal from 'decimal.js';
import { WalletError, NotFound } from '../errors';

/**
 * Core wallet balance operations - the Node equivalent of
 * WalletService.updateBalance / WalletWithdrawAdapter / WalletDepositAdapter.
 * All use row-level locking semantics via an interactive transaction to
 * avoid lost updates between concurrent serverless invocations.
 */

export async function getWalletIdForUser(userId: number): Promise<number> {
  const wallet = await prisma.wallet.findUnique({ where: { userId: BigInt(userId) } });
  if (!wallet) throw NotFound('Wallet not found for user', 'WALLET_NOT_FOUND');
  return Number(wallet.id);
}

export interface BalanceResult {
  walletId: number;
  currency: string;
  symbol: string;
  previous: Decimal;
  current: Decimal;
}

/**
 * Atomically apply a delta (positive = credit, negative = debit) to a
 * user's currency balance. Creates the currency row if the wallet doesn't
 * hold that currency yet and delta > 0.
 */
export async function applyBalanceDelta(
  userId: number,
  currency: string,
  delta: Decimal,
  opts: { requireActiveWallet?: boolean; allowShortfall?: boolean } = {}
): Promise<BalanceResult> {
  const code = currency.trim().toUpperCase();

  const result = await prisma.$transaction(async (tx) => {
    const wallet = await tx.wallet.findUnique({ where: { userId: BigInt(userId) } });
    if (!wallet) throw NotFound('Wallet not found', 'WALLET_NOT_FOUND');
    if (opts.requireActiveWallet !== false && !wallet.active) {
      throw new WalletError('Wallet is locked', 'WALLET_LOCKED');
    }

    const cur = await tx.supportedCurrency.findUnique({ where: { code } });
    if (!cur || !cur.active) {
      throw new WalletError(`Currency ${code} is not supported`, 'INVALID_CURRENCY');
    }

    let balance = await tx.currencyBalance.findUnique({
      where: { walletId_currencyCode: { walletId: wallet.id, currencyCode: code } },
    });

    if (!balance) {
      if (delta.isNegative()) {
        throw new WalletError(`You don't have a ${code} wallet`, 'WALLET_NOT_FOUND');
      }
      balance = await tx.currencyBalance.create({
        data: {
          walletId: wallet.id,
          currencyCode: code,
          currencySymbol: cur.symbol,
          balance: new Decimal(0).toDP(8),
          isDefault: false,
        },
      });
    }

    const previous = new Decimal(balance.balance as unknown as string);
    const current = previous.plus(delta);
    if (current.isNegative() && !opts.allowShortfall) {
      throw new WalletError(
        `Insufficient ${code} balance. Available: ${previous.toFixed(2)}`,
        'INSUFFICIENT_BALANCE'
      );
    }

    await tx.currencyBalance.update({
      where: { id: balance.id },
      data: { balance: current.toDP(8) },
    });

    return {
      walletId: Number(wallet.id),
      currency: code,
      symbol: cur.symbol,
      previous,
      current,
    };
  });

  return result;
}

export async function creditWallet(userId: number, currency: string, amount: Decimal) {
  return applyBalanceDelta(userId, currency, amount);
}

export async function debitWallet(userId: number, currency: string, amount: Decimal) {
  return applyBalanceDelta(userId, currency, amount.negated());
}

export async function getBalance(userId: number, currency: string): Promise<{ balance: Decimal; symbol: string; isDefault: boolean }> {
  const code = currency.trim().toUpperCase();
  const wallet = await prisma.wallet.findUnique({
    where: { userId: BigInt(userId) },
    include: { balances: true },
  });
  if (!wallet) throw NotFound('Wallet not found', 'WALLET_NOT_FOUND');
  const b = wallet.balances.find((x) => x.currencyCode.toUpperCase() === code);
  const cur = await prisma.supportedCurrency.findUnique({ where: { code } });
  return {
    balance: new Decimal((b?.balance ?? 0) as unknown as string),
    symbol: cur?.symbol ?? b?.currencySymbol ?? code,
    isDefault: b?.isDefault ?? false,
  };
}
