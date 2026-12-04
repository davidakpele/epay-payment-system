// Only load dotenv in local development — Vercel injects env vars natively.
if (process.env.NODE_ENV !== "production" && !process.env.VERCEL) {
  require("dotenv").config();
}

import { defineConfig } from "prisma/config";

/**
 * Prisma 7 configuration: connection URLs now live here (schema no longer
 * holds `url`). Migrations/CLI use DATABASE_URL_DIRECT when set.
 */
export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: {
    url: process.env.DATABASE_URL ?? process.env.DATABASE_URL_DIRECT ?? "",
  },
});
