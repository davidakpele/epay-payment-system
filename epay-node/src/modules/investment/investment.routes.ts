import { Router, Request, Response, NextFunction } from "express";
import {
  INVESTMENT_PLANS,
  calculateSchema,
  createSchema,
  listForUser,
  getById,
  mature,
  calculate,
  createInvestment,
  serializeInvestment,
} from "./investment.service";
import { type AuthedRequest } from "../../common/middleware/auth";
import { Forbidden } from "../../common/errors";

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);
}

function user(req: Request) {
  return (req as AuthedRequest).user!;
}

function canAccessUser(req: Request, userId: number) {
  return (
    user(req).userId === userId ||
    ["ADMIN", "SUPER_USER", "CUSTOMER_SERVICE"].includes(user(req).role)
  );
}

// GET /investments/plans - static plan catalog
router.get(
  "/plans",
  h(async (_req, res) => {
    res.json({
      success: true,
      message: "Investment plans",
      data: INVESTMENT_PLANS,
    });
  }),
);

// POST /investments/calculate
router.post(
  "/calculate",
  h(async (req, res) => {
    const parsed = calculateSchema.parse(req.body ?? {});
    res.json(await calculate(parsed));
  }),
);

// POST /investments/create
router.post(
  "/create",
  h(async (req, res) => {
    const parsed = createSchema.parse(req.body ?? {});
    res.status(201).json(await createInvestment(user(req).userId, parsed, req));
  }),
);

// GET /investments/user/:userId (owner or admin)
router.get(
  "/user/:userId",
  h(async (req, res) => {
    const target = Number(req.params.userId);
    if (!canAccessUser(req, target)) {
      throw Forbidden("You can only view your own investments");
    }
    res.json(await listForUser(target));
  }),
);

// GET /investments/:id (owner or admin)
router.get(
  "/:id",
  h(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      throw Forbidden("Invalid investment id");
    }
    const { inv, planId } = await getById(id);
    if (!canAccessUser(req, Number(inv.userId))) {
      throw Forbidden("You can only view your own investments");
    }
    res.json({
      success: true,
      message: "Investment details",
      data: serializeInvestment({ ...inv, planId }),
    });
  }),
);

// POST /investments/:id/mature (owner)
router.post(
  "/:id/mature",
  h(async (req, res) => {
    res.json(await mature(user(req).userId, Number(req.params.id)));
  }),
);

export default router;
