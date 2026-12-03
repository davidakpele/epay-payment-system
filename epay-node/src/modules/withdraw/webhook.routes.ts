import { Router, Request, Response, NextFunction } from 'express';
import { prisma } from '../../lib/prisma';
import Decimal from 'decimal.js';
import { verifyWebhookSignature } from '../../common/services/paystack';
import { creditWallet } from '../../common/services/wallet-core';
import { advanceTransaction } from '../../common/services/history';
import { notify } from '../../common/services/notification';

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
}

/**
 * POST /webhook/withdraw/paystack
 * Handles transfer.success / transfer.failed / transfer.reversed.
 * On failure or reversal the debited amount is refunded automatically.
 */
router.post('/withdraw/paystack', h(async (req, res) => {
  const raw = (req as Request & { rawBody?: string }).rawBody ?? '';
  const signature = req.headers['x-paystack-signature'] as string | undefined;

  if (!raw || !verifyWebhookSignature(raw, signature)) {
    return res.status(401).json({ success: false, message: 'Invalid signature' });
  }

  const event = JSON.parse(raw) as {
    event: string;
    data: { reference: string; amount: number; currency: string; reason?: string; transfer_code?: string };
  };

  const txn = await prisma.transaction.findFirst({
    where: { reference: event.data.reference, transactionType: 'BANK_WITHDRAWAL' },
    orderBy: { id: 'desc' },
  });

  if (txn && ['DELIVERED', 'COMPLETED', 'SETTLED', 'REVERSED'].includes(txn.currentStatus) && event.event === 'transfer.success') {
    return res.status(200).json({ success: true, message: 'Already processed' });
  }

  if (txn) {
    const userId = Number(txn.userId);
    const amount = new Decimal(event.data.amount).dividedBy(100);
    const currency = event.data.currency ?? txn.currency;

    if (event.event === 'transfer.success') {
      await advanceTransaction(txn.transactionId, 'DELIVERED', 'PAYSTACK', 'Transfer delivered');
    } else if (event.event === 'transfer.failed' || event.event === 'transfer.reversed') {
      const refund = await creditWallet(userId, currency, amount);
      await advanceTransaction(
        txn.transactionId,
        event.event === 'transfer.reversed' ? 'REVERSED' : 'FAILED',
        'PAYSTACK',
        event.data.reason ?? event.event
      );
      const user = await prisma.user.findUnique({ where: { id: BigInt(userId) } });
      if (user) {
        void notify.credit(
          user.email,
          amount.toFixed(2),
          currency,
          `Withdrawal ${event.event === 'transfer.reversed' ? 'reversed' : 'failed'} - amount refunded`,
          refund.current.toFixed(2)
        );
      }
    }
  }

  res.status(200).json({ success: true, message: 'Webhook processed' });
}));

export default router;
