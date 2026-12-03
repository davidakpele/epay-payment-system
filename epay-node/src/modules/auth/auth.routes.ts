import { Router, Request, Response, NextFunction } from 'express';
import { authService as svc } from './auth.service';
import { AppError } from '../../common/errors';

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
  };
}

router.post('/register', h(async (req, res) => {
  const parsed = svc.registerSchema.parse(req.body ?? {});
  const result = await svc.register(parsed);
  res.status(201).json(result);
}));

router.post('/login', h(async (req, res) => {
  const parsed = svc.loginSchema.parse(req.body ?? {});
  const result = await svc.login(parsed, req);
  res.set(result.headers).status(result.status).json(result.body);
}));

router.post('/send-verify-code', h(async (req, res) => {
  const parsed = svc.sendVerifyCodeSchema.parse(req.body ?? {});
  res.json(await svc.sendVerifyCode(parsed));
}));

router.get('/verify', h(async (req, res) => {
  const token = (req.query.token as string) ?? '';
  if (!token) throw new AppError(400, 'Token is required', 'INVALID_INPUT');
  res.json(await svc.verifyUser(token));
}));

router.get('/resend-verification', h(async (req, res) => {
  const id = (req.query.id as string) ?? (req.query.email as string) ?? (req.query.username as string) ?? '';
  if (!id) throw new AppError(400, 'id, email or username is required', 'INVALID_INPUT');
  res.json(await svc.resendVerification(id));
}));

router.post('/forgot-password', h(async (req, res) => {
  const parsed = svc.forgotPasswordSchema.parse(req.body ?? {});
  res.json(await svc.forgotPassword(parsed, req));
}));

router.post('/reset-password', h(async (req, res) => {
  const parsed = svc.resetPasswordSchema.parse(req.body ?? {});
  res.json(await svc.resetPassword(parsed));
}));

router.post('/forgot-username', h(async (req, res) => {
  const parsed = svc.forgotUsernameSchema.parse(req.body ?? {});
  res.json(await svc.forgotUsername(parsed));
}));

router.get('/logout', h(async (req, res) => {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) {
    res.json(await svc.logout(header.slice(7).trim()));
  } else {
    res.json({ success: true, message: 'Logged out' });
  }
}));

router.post('/refresh', h(async (req, res) => {
  const parsed = svc.refreshSchema.parse(req.body ?? {});
  res.json(await svc.refresh(parsed));
}));

export default router;
