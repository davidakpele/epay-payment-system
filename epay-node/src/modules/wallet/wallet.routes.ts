import { Router, Request, Response, NextFunction } from 'express';
import { walletService as svc } from './wallet.service';
import { requireRole, requireInternalSecret, type AuthedRequest } from '../../common/middleware/auth';

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
}

function user(req: Request) {
  return (req as AuthedRequest).user!;
}

// GET /wallet/userId/:userId - full wallet
router.get('/userId/:userId(\\d+)', h(async (req, res) => {
  const requester = user(req);
  const target = Number(req.params.userId);
  if (requester.userId !== target && !['ADMIN', 'SUPER_USER', 'CUSTOMER_SERVICE'].includes(requester.role)) {
    return res.status(403).json({ success: false, message: 'You can only view your own wallet' });
  }
  res.json({ success: true, data: await svc.getWalletForUser(target) });
}));

// GET /wallet/:userId/balance/:currency
router.get('/:userId(\\d+)/balance/:currency', h(async (req, res) => {
  const requester = user(req);
  const target = Number(req.params.userId);
  if (requester.userId !== target && !['ADMIN', 'SUPER_USER', 'CUSTOMER_SERVICE'].includes(requester.role)) {
    return res.status(403).json({ success: false, message: 'Forbidden' });
  }
  res.json({ success: true, data: await svc.getBalanceFor(target, req.params.currency) });
}));

// POST /wallet - create wallet
router.post('/', h(async (req, res) => {
  const parsed = svc.createWalletSchema.parse({ userId: user(req).userId, ...(req.body ?? {}) });
  res.status(201).json({
    success: true,
    message: 'Wallet created',
    data: await svc.createWalletForUser(parsed.userId, parsed.baseCurrency),
  });
}));

// POST /wallet/:userId/currencies
router.post('/:userId(\\d+)/currencies', h(async (req, res) => {
  const requester = user(req);
  const target = Number(req.params.userId);
  if (requester.userId !== target && !['ADMIN', 'SUPER_USER'].includes(requester.role)) {
    return res.status(403).json({ success: false, message: 'Forbidden' });
  }
  const parsed = svc.addCurrencySchema.parse(req.body ?? {});
  res.json(await svc.addCurrency(target, parsed.currency));
}));

// PATCH /wallet/:userId/currencies/:currency/default
router.patch('/:userId(\\d+)/currencies/:currency/default', h(async (req, res) => {
  const requester = user(req);
  const target = Number(req.params.userId);
  if (requester.userId !== target && !['ADMIN', 'SUPER_USER'].includes(requester.role)) {
    return res.status(403).json({ success: false, message: 'Forbidden' });
  }
  res.json(await svc.setDefaultCurrency(target, req.params.currency));
}));

// POST /wallet/create/:userId/pin
router.post('/create/:userId(\\d+)/pin', h(async (req, res) => {
  const requester = user(req);
  const target = Number(req.params.userId);
  if (requester.userId !== target && !['ADMIN', 'SUPER_USER'].includes(requester.role)) {
    return res.status(403).json({ success: false, message: 'Forbidden' });
  }
  const parsed = svc.setPinSchema.parse({ userId: target, ...(req.body ?? {}) });
  res.status(201).json(await svc.createPin(parsed.userId, parsed.pin));
}));

// PUT /wallet/:userId/pin
router.put('/:userId(\\d+)/pin', h(async (req, res) => {
  const requester = user(req);
  const target = Number(req.params.userId);
  if (requester.userId !== target) return res.status(403).json({ success: false, message: 'Forbidden' });
  const parsed = svc.changePinSchema.parse(req.body ?? {});
  res.json(await svc.changePin(target, parsed.oldPin, parsed.newPin));
}));

// POST /wallet/transfer
router.post('/transfer', h(async (req, res) => {
  const parsed = svc.transferSchema.parse(req.body ?? {});
  res.json(await svc.transfer(user(req).userId, parsed, req));
}));

// POST /wallet/:userId/swap
router.post('/:userId(\\d+)/swap', h(async (req, res) => {
  const requester = user(req);
  const target = Number(req.params.userId);
  if (requester.userId !== target) return res.status(403).json({ success: false, message: 'Forbidden' });
  const parsed = svc.swapSchema.parse(req.body ?? {});
  res.json(await svc.swap(target, parsed));
}));

// PATCH /wallet/balance (admin adjust)
router.patch('/balance', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  const parsed = svc.adminAdjustSchema.parse(req.body ?? {});
  res.json(await svc.adminAdjust(parsed, user(req).userId));
}));

// POST /wallet/refund (admin)
router.post('/refund', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  const parsed = svc.refundSchema.parse(req.body ?? {});
  res.json(await svc.refund(parsed, user(req).userId));
}));

// -- Internal service endpoints (guarded by shared secret) --
router.post('/internal/maintenance/debit', requireInternalSecret, h(async (req, res) => {
  const parsed = svc.internalDebitSchema.parse(req.body ?? {});
  res.json(await svc.internalDebit(parsed, 'maintenance'));
}));
router.post('/internal/investment/debit', requireInternalSecret, h(async (req, res) => {
  const parsed = svc.internalDebitSchema.parse(req.body ?? {});
  res.json(await svc.internalDebit(parsed, 'investment'));
}));
router.post('/internal/investment/credit', requireInternalSecret, h(async (req, res) => {
  const parsed = svc.internalDebitSchema.parse(req.body ?? {});
  res.json(await svc.internalCredit(parsed, 'investment'));
}));
router.post('/internal/savings/debit', requireInternalSecret, h(async (req, res) => {
  const parsed = svc.internalDebitSchema.parse(req.body ?? {});
  res.json(await svc.internalDebit(parsed, 'savings'));
}));
router.post('/internal/savings/credit', requireInternalSecret, h(async (req, res) => {
  const parsed = svc.internalDebitSchema.parse(req.body ?? {});
  res.json(await svc.internalCredit(parsed, 'savings'));
}));

export default router;
