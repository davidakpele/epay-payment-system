import { Request, Response, NextFunction } from "express";
import { ZodError } from "zod";
import { AppError } from "./errors";
import { fail } from "./api-response";
import { Prisma } from '../generated/prisma/client.js';
import { randomUUID } from "crypto";

/**
 * Mirrors the Java GlobalExceptionHandler: every error becomes
 * an ApiResponse envelope with an errorId for support reference.
 */
export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
) {
  const errorId = randomUUID();

  if (err instanceof AppError) {
    res.status(err.status).json({
      ...fail(err.message, err.message, err.errorCode),
      errorId,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({
      success: false,
      message: "Validation failed",
      errorCode: "VALIDATION_ERROR",
      errorId,
      details: err.issues.map((e) => ({
        path: (e.path ?? []).map(String).join("."),
        message: e.message,
      })),
    });
    return;
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    const map: Record<string, { status: number; msg: string }> = {
      P2002: {
        status: 409,
        msg: "A record with these unique values already exists",
      },
      P2025: { status: 404, msg: "Record not found" },
    };
    const m = map[err.code];
    if (m) {
      res.status(m.status).json(fail(m.msg, m.msg, err.code));
      return;
    }
  }

  console.error(`[error ${errorId}]`, err);
  const message =
    process.env.NODE_ENV === "production"
      ? "An unexpected error occurred. Quote this ID to support: " + errorId
      : err instanceof Error
        ? err.message
        : String(err);

  res.status(500).json({
    ...fail(message, "INTERNAL_ERROR", "INTERNAL_ERROR"),
    errorId,
  });
}

export function notFoundHandler(req: Request, res: Response) {
  res
    .status(404)
    .json(
      fail(
        `No route matches ${req.method} ${req.path}`,
        "NOT_FOUND",
        "NOT_FOUND",
      ),
    );
}
