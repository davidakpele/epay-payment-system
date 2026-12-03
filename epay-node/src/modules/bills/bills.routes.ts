import { Router, Request, Response, NextFunction } from 'express';
import { billsService as svc } from './bills.service';
import { type AuthedRequest } from '../../common/middleware/auth';
import { Forbidden } from '../../common/errors';

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
}

function user(req: Request) {
  return (req as AuthedRequest).user!;
}

function canAccessUser(req: Request, userId: number) {
  return user(req).userId === userId || ['ADMIN', 'SUPER_USER'].includes(user(req).role);
}

// POST /bills/airtime
router.post('/airtime', h(async (req, res) => {
  const parsed = svc.airtimeSchema.parse(req.body ?? {});
  res.status(201).json(await svc.payBill(user(req).userId, 'AIRTIME', parsed, {
    recipient: parsed.phoneNumber,
    provider: parsed.provider.toUpperCase(),
    product: 'AIRTIME',
    description: `Airtime recharge - ${parsed.provider.toUpperCase()} ${parsed.phoneNumber}`,
    successMessage: 'Airtime purchased successfully.',
  }));
}));

// POST /bills/data
router.post('/data', h(async (req, res) => {
  const parsed = svc.dataSchema.parse(req.body ?? {});
  res.status(201).json(await svc.payBill(user(req).userId, 'DATA', parsed, {
    recipient: parsed.phoneNumber,
    provider: parsed.provider.toUpperCase(),
    product: parsed.bundleName ?? 'DATA_BUNDLE',
    description: `Data bundle - ${parsed.provider.toUpperCase()} ${parsed.bundleName ?? ''} ${parsed.phoneNumber}`.trim(),
    successMessage: 'Data bundle purchased successfully.',
  }));
}));

// POST /bills/cabletv
router.post('/cabletv', h(async (req, res) => {
  const parsed = svc.cableTvSchema.parse(req.body ?? {});
  res.status(201).json(await svc.payBill(user(req).userId, 'CABLETV', parsed, {
    recipient: parsed.smartCardNumber,
    provider: parsed.provider.toUpperCase(),
    product: parsed.package,
    description: `Cable TV subscription - ${parsed.provider.toUpperCase()} ${parsed.package} (${parsed.smartCardNumber})`,
    successMessage: 'Cable TV subscription activated successfully.',
  }));
}));

// POST /bills/electricity
router.post('/electricity', h(async (req, res) => {
  const parsed = svc.electricitySchema.parse(req.body ?? {});
  res.status(201).json(await svc.payBill(user(req).userId, 'ELECTRICITY', parsed, {
    recipient: parsed.meterNumber,
    provider: parsed.provider.toUpperCase(),
    product: parsed.meterType ?? 'PREPAID',
    description: `Electricity payment - ${parsed.provider.toUpperCase()} ${parsed.meterType ?? ''} meter ${parsed.meterNumber}`.replace(/\s+/g, ' '),
    successMessage: 'Electricity token generated successfully.',
  }));
}));

// POST /bills/betting
router.post('/betting', h(async (req, res) => {
  const parsed = svc.bettingSchema.parse(req.body ?? {});
  res.status(201).json(await svc.payBill(user(req).userId, 'BETTING', parsed, {
    recipient: parsed.bettingAccountId,
    provider: parsed.bettingPlatform.toUpperCase(),
    product: 'BETTING_WALLET',
    description: `Betting wallet top-up - ${parsed.bettingPlatform.toUpperCase()} account ${parsed.bettingAccountId}`,
    successMessage: 'Betting wallet funded successfully.',
  }));
}));

// POST /bills/shopping
router.post('/shopping', h(async (req, res) => {
  const parsed = svc.shoppingSchema.parse(req.body ?? {});
  res.status(201).json(await svc.payBill(user(req).userId, 'SHOPPING', parsed, {
    recipient: parsed.orderId,
    provider: parsed.merchant.toUpperCase(),
    product: 'SHOPPING_ORDER',
    description: `Shopping payment - ${parsed.merchant.toUpperCase()} order ${parsed.orderId}`,
    successMessage: 'Shopping payment processed successfully.',
  }));
}));

// GET /bills/history?userId= - the user's BILL_PAYMENT transactions (owner or admin)
router.get('/history', h(async (req, res) => {
  const target = Number(req.query.userId ?? user(req).userId);
  if (!canAccessUser(req, target)) {
    throw Forbidden('You can only view your own bill history');
  }
  res.json(await svc.billHistory(target));
}));

export default router;
