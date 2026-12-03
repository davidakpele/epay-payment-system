import express from "express";
import cors from "cors";
import helmet from "helmet";
import { env } from "./config/env";
import { errorHandler, notFoundHandler } from "./common/error-handler";
import {
  botDetection,
  inputValidation,
  rateLimit,
  securityHeaders,
} from "./common/middleware/security";
import { requestAudit } from "./common/middleware/audit";
import { ddosProtection } from "./common/middleware/ddos";

import authRoutes from "./modules/auth/auth.routes";
import userRoutes from "./modules/auth/user.routes";
import kycRoutes from "./modules/auth/kyc.routes";
import settingsRoutes from "./modules/auth/settings.routes";

import walletRoutes from "./modules/wallet/wallet.routes";
import adminCurrencyRoutes from "./modules/wallet/admin-currency.routes";

import depositRoutes from "./modules/deposit/deposit.routes";
import depositWebhookRoutes from "./modules/deposit/webhook.routes";
import withdrawRoutes from "./modules/withdraw/withdraw.routes";
import withdrawWebhookRoutes from "./modules/withdraw/webhook.routes";

import bankRoutes from "./modules/bank/bank.routes";
import beneficiaryRoutes from "./modules/beneficiary/beneficiary.routes";
import billRoutes from "./modules/bills/bills.routes";
import investmentRoutes from "./modules/investment/investment.routes";
import virtualCardRoutes from "./modules/virtual-card/virtual-card.routes";
import historyRoutes from "./modules/history/history.routes";
import supportRoutes from "./modules/support/support.routes";
import ticketRoutes from "./modules/support/tickets.routes";
import developerRoutes from "./modules/developer/developer.routes";

import adminRoutes from "./modules/admin/admin.routes";
import cronRoutes from "./modules/cron/cron.routes";

import docsRouter, { mountSwagger } from "./modules/docs/docs.routes";
import { corsMiddleware } from "./common/middleware/cors";
import { accessLog } from "./common/middleware/access-log";

export function createApp() {
  const app = express();

  app.set("trust proxy", 1);

  // -- CORS (port of CorsAutoConfiguration) --
  app.use(corsMiddleware());

  // -- Access log (port of ServletAccessLogFilter + HttpRequestHeaderLogFilter) --
  app.use(accessLog);

  app.use(
    helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: false }),
  );

  app.use(
    helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: false }),
  );

  // Webhooks need the RAW body for HMAC verification.
  app.use(
    express.json({
      limit: "12mb",
      verify: (req, res, buf) => {
        (req as express.Request & { rawBody?: string }).rawBody =
          buf.toString("utf8");
      },
    }),
  );
  app.use(express.urlencoded({ extended: true }));

  // -- Filter stack (same order as the Java security filter chain) --
  app.use(ddosProtection);
  app.use(botDetection);
  app.use(inputValidation);
  app.use(rateLimit);
  app.use(securityHeaders);

  // -- Health --
  app.get("/v1/health", (_req, res) =>
    res.json({ status: "UP", timestamp: new Date().toISOString() }),
  );

  // -- API docs (permitAll, like springdoc /docs + /v3/api-docs) --
  app.use("/", docsRouter);
  mountSwagger(app);

  // -- Public routes (permitAll in the Java config) --
  app.use("/auth", authRoutes);
  app.use("/webhook", depositWebhookRoutes, withdrawWebhookRoutes);
  app.use("/support", supportRoutes); // internally splits public vs authenticated

  // -- Authenticated routes (JWT filter + session check + audit) --
  const { requireAuth } = require("./common/middleware/auth");
  app.use(requireAuth, requestAudit);

  app.use("/user", userRoutes);
  app.use("/kyc", kycRoutes);
  app.use("/settings", settingsRoutes);
  app.use("/receipt", require("./modules/auth/receipt.routes").default);

  app.use("/wallet", walletRoutes);
  app.use("/admin/currencies", adminCurrencyRoutes);

  app.use("/deposit", depositRoutes);
  app.use("/withdrawals", withdrawRoutes);

  app.use("/bank", bankRoutes);
  app.use("/beneficiaries", beneficiaryRoutes);
  app.use("/bills", billRoutes);
  app.use("/investments", investmentRoutes);
  app.use("/virtual-cards", virtualCardRoutes);
  app.use("/history", historyRoutes);
  app.use("/tickets", ticketRoutes);
  app.use("/developer", developerRoutes);
  app.use(
    "/blacklist",
    require("./modules/blacklist/blacklist.routes").default,
  );

  // -- Admin (role-checked inside the router) --
  app.use("/admin", adminRoutes);

  // -- Cron (Vercel Cron hits these; guarded by CRON_SECRET) --
  app.use("/api/cron", cronRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
