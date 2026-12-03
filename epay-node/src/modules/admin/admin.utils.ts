import { Request } from "express";
import { type AuthedRequest } from "../../common/middleware/auth";

export function h(
  fn: (req: Request, res: import("express").Response) => Promise<unknown>,
) {
  return (
    req: Request,
    res: import("express").Response,
    next: import("express").NextFunction,
  ) => fn(req, res).catch(next);
}

export function user(req: Request) {
  return (req as AuthedRequest).user!;
}

export function isAdmin(req: Request) {
  return ["ADMIN", "SUPER_USER"].includes(user(req).role);
}

export function isStaff(req: Request) {
  return ["ADMIN", "SUPER_USER", "CUSTOMER_SERVICE"].includes(user(req).role);
}

export function paged(req: Request, defLimit = 50) {
  const page = Math.max(1, Number(req.query.page ?? 1));
  const limit = Math.min(200, Number(req.query.limit ?? defLimit));
  return { skip: (page - 1) * limit, take: limit, page, limit };
}

export function paginationMeta(total: number, page: number, limit: number) {
  return { total, page, limit, totalPages: Math.ceil(total / limit) };
}
