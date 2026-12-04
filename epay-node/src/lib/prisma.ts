import { PrismaClient } from "../generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";

/**
 * Prisma 7 client: connection is made through the pg driver adapter.
 * On Vercel each lambda instance reuses one client + pool.
 *
 * The client is created lazily on the first import — the Pool constructor
 * does NOT open a connection immediately, so this is safe to load during
 * Vercel's build/import phase even before DATABASE_URL is available.
 * The actual error (if DATABASE_URL is missing) surfaces on the first query.
 */

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

function createPrismaClient(): PrismaClient {
  const connectionString = process.env.DATABASE_URL;

  const pool = new Pool({
    connectionString,
    ...(connectionString?.includes("pooler.supabase.com")
      ? { max: 1, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 10_000 }
      : { max: 10, idleTimeoutMillis: 30_000 }),
  });

  const adapter = new PrismaPg(pool);
  return new PrismaClient({
    adapter,
    log:
      process.env.NODE_ENV === "development"
        ? (["warn", "error"] as never)
        : (["error"] as never),
  });
}

export const prisma = globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
