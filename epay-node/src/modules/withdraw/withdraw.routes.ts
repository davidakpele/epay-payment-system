import { Router, Request, Response, NextFunction } from 'express';
import { withdrawService as svc } from './withdraw.service';
import { requirePermission, type AuthedRequest } from '../../common/middleware/auth';
import { extractIp } from '../../common/middleware/security';

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
}

// POST /withdrawals/user - wallet-to-wallet (needs payment:create + valid session)
router.post('/user', requirePermission('payment:create'), h(async (req, res) => {
  const parsed = svc.userWithdrawSchema.parse({
    ...(req.body ?? {}),
    senderUserId: (req as AuthedRequest).user!.userId,
  });
  res.status(201).json(await svc.userWithdraw((req as AuthedRequest).user!.userId, parsed, { ip: extractIp(req) }));
}));

// POST /withdrawals/bank - external bank payout
router.post('/bank', h(async (req, res) => {
  const parsed = svc.bankWithdrawSchema.parse({
    ...(req.body ?? {}),
    userId: (req as AuthedRequest).user!.userId,
  });
  res.status(201).json(await svc.bankWithdraw((req as AuthedRequest).user!.userId, parsed, { ip: extractIp(req) }));
}));

export default router;
