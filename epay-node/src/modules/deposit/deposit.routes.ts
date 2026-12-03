import { Router, Request, Response, NextFunction } from 'express';
import { depositService as svc } from './deposit.service';
import { type AuthedRequest } from '../../common/middleware/auth';

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
}

// POST /deposit/initiate
router.post('/initiate', h(async (req, res) => {
  const parsed = svc.initiateSchema.parse({ userId: (req as AuthedRequest).user!.userId, ...(req.body ?? {}) });
  res.status(201).json(await svc.initiateDeposit(parsed));
}));

// POST /deposit/verify
router.post('/verify', h(async (req, res) => {
  const parsed = svc.verifySchema.parse(req.body ?? {});
  res.json(await svc.verifyAndSettle(parsed));
}));

export default router;
