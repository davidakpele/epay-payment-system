import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { prisma } from '../../lib/prisma';
import Decimal from 'decimal.js';
import { verifyWebhookSignature } from '../../common/services/paystack';
import { settleDeposit } from './deposit.service';

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
}

/**
 * POST /webhook/deposit/paystack
 * Verified via X-Paystack-Signature (HMAC-SHA512 of raw body).
 * Handles charge.success (wallet funding) - idempotent via settleDeposit.
 */
router.post('/deposit/paystack', expressRaw, h(async (req, res) => {
  const raw = (req as Request & { rawBody?: string }).rawBody ?? '';
  const signature = req.headers['x-paystack-signature'] as string | undefined;

  if (!verifyWebhookSignature(raw, signature)) {
    return res.status(401).json({ success: false, message: 'Invalid signature' });
  }

  let event: { event: string; data: { reference: string; amount: number; currency: string; status?: string } };
  try {
    event = JSON.parse(raw);
  } catch {
    return res.status(400).json({ success: false, message: 'Malformed payload' });
  }

  if (event.event === 'charge.success') {
    const txn = await prisma.transaction.findFirst({
      where: { reference: event.data.reference, transactionType: 'DEPOSIT' },
      orderBy: { id: 'desc' },
    });
    if (txn) {
      await settleDeposit(
        txn.transactionId,
        Number(txn.userId),
        new Decimal(event.data.amount).dividedBy(100),
        event.data.currency,
        event.data.reference,
        'PAYSTACK'
      );
    }
  }

  res.status(200).json({ success: true, message: 'Webhook processed' });
}));

/**
 * POST /webhook/deposit/flutterwave
 * Flutterwave signs with Verif-hash (SHA256 of the secret key).
 */
router.post('/deposit/flutterwave', expressRaw, h(async (req, res) => {
  const secret = process.env.FLUTTERWAVE_SECRET_KEY;
  const provided = req.headers['verifhash'] as string | undefined;
  const expected = secret ? crypto.createHash('sha256').update(secret).digest('hex') : '';

  if (!secret || !provided || provided.toLowerCase() !== expected) {
    return res.status(401).json({ success: false, message: 'Invalid signature' });
  }

  const body = req.body as {
    event?: string;
    data?: { tx_ref?: string; amount?: number; currency?: string; status?: string };
  };

  if (body?.event === 'charge.completed' && body.data?.status === 'successful' && body.data.tx_ref) {
    const txn = await prisma.transaction.findFirst({
      where: { reference: body.data.tx_ref, transactionType: 'DEPOSIT' },
      orderBy: { id: 'desc' },
    });
    if (txn) {
      await settleDeposit(
        txn.transactionId,
        Number(txn.userId),
        new Decimal(body.data.amount ?? txn.grossAmount as unknown as string),
        body.data.currency ?? txn.currency,
        body.data.tx_ref,
        'FLUTTERWAVE'
      );
    }
  }

  res.status(200).json({ success: true, message: 'Webhook processed' });
}));

// Webhooks must not be JSON-parsed before signature verification; ensure raw body exists.
function expressRaw(req: Request, res: Response, next: NextFunction) {
  if (typeof (req as Request & { rawBody?: string }).rawBody === 'string') return next();
  // Fallback: rebuild from parsed body (signature already matched only if rawBody existed,
  // so this branch effectively rejects).
  res.status(400).json({ success: false, message: 'Raw body missing' });
}

export default router;
