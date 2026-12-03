import { prisma } from "../../lib/prisma";
import { z } from "zod";
import { BadRequest, Conflict, NotFound } from "../../common/errors";
import * as paystack from "../../common/services/paystack";

// -- Schemas ---------------------------------------------------

export const addBankSchema = z.object({
  bankCode: z.string().min(2).max(20),
  bankName: z.string().min(2).max(150),
  accountHolderName: z.string().min(2).max(150).optional(),
  accountNumber: z.string().regex(/^\d{6,20}$/, "Invalid account number"),
});

export const bulkDeleteSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(100),
});

// -- Helpers ---------------------------------------------------

function gatewayConfigured(): boolean {
  return Boolean(process.env.PAYSTACK_SECRET_KEY);
}

/** Mirrors the Java fallback bank list when Paystack is not configured. */
const STATIC_NGN_BANKS: { name: string; code: string; active: boolean }[] = [
  { name: "Access Bank", code: "044", active: true },
  { name: "Citibank", code: "023", active: true },
  { name: "Diamond Bank", code: "063", active: true },
  { name: "Ecobank", code: "050", active: true },
  { name: "Fidelity Bank", code: "070", active: true },
  { name: "First Bank of Nigeria", code: "011", active: true },
  { name: "First City Monument Bank", code: "214", active: true },
  { name: "Guaranty Trust Bank", code: "058", active: true },
  { name: "Heritage Bank", code: "030", active: true },
  { name: "Keystone Bank", code: "082", active: true },
  { name: "Kuda Microfinance Bank", code: "50211", active: true },
  { name: "Polaris Bank", code: "076", active: true },
  { name: "Stanbic IBTC Bank", code: "221", active: true },
  { name: "Standard Chartered", code: "068", active: true },
  { name: "Sterling Bank", code: "232", active: true },
  { name: "Union Bank of Nigeria", code: "032", active: true },
  { name: "United Bank for Africa", code: "033", active: true },
  { name: "Unity Bank", code: "215", active: true },
  { name: "Wema Bank", code: "035", active: true },
  { name: "Zenith Bank", code: "057", active: true },
];

function toDto(x: {
  id: bigint;
  bankCode: string | null;
  bankName: string | null;
  accountHolderName: string | null;
  accountNumber: string;
  userId: bigint;
  createdOn: Date | null;
}) {
  return {
    id: Number(x.id),
    bankCode: x.bankCode,
    bankName: x.bankName,
    accountHolderName: x.accountHolderName,
    accountNumber: x.accountNumber,
    userId: Number(x.userId),
    createdOn: x.createdOn,
  };
}

// -- Operations -------------------------------------------------

/**
 * Add a bank account for a user. When Paystack is configured the account
 * number is resolved against the gateway and the resolved account name
 * (plus a `verified: true` flag) is stored; otherwise the account is
 * accepted as-is and marked unverified.
 */
export async function addBankAccount(
  userId: number,
  input: z.infer<typeof addBankSchema>,
) {
  let accountHolderName = input.accountHolderName ?? null;
  let verified = false;

  if (gatewayConfigured()) {
    try {
      const resolved = await paystack.resolveAccountNumber(
        input.accountNumber,
        input.bankCode,
      );
      if (resolved?.account_name) {
        accountHolderName = resolved.account_name;
        verified = true;
      }
    } catch {
      throw BadRequest(
        "Could not verify this account number against the selected bank",
        "ACCOUNT_RESOLUTION_FAILED",
      );
    }
  }

  const existing = await prisma.userBankList.findUnique({
    where: { accountNumber: input.accountNumber },
  });
  if (existing)
    throw Conflict(
      "This bank account has already been saved",
      "ACCOUNT_EXISTS",
    );

  const created = await prisma.userBankList.create({
    data: {
      bankCode: input.bankCode,
      bankName: input.bankName,
      accountHolderName,
      accountNumber: input.accountNumber,
      userId: BigInt(userId),
    },
  });

  return {
    success: true,
    message: verified
      ? "Bank account added and verified"
      : "Bank account added (unverified - gateway not configured)",
    data: { ...toDto(created), verified },
  };
}

export async function listForUser(userId: number) {
  const rows = await prisma.userBankList.findMany({
    where: { userId: BigInt(userId) },
    orderBy: { id: "desc" },
  });
  return {
    success: true,
    message: "Bank accounts fetched",
    data: { accounts: rows.map(toDto) },
  };
}

export async function getById(id: bigint) {
  const row = await prisma.userBankList.findUnique({ where: { id } });
  if (!row) throw NotFound("Bank account not found");
  return { success: true, message: "Bank account fetched", data: toDto(row) };
}

/**
 * Bulk delete: only rows owned by `userId` are removed (admins may
 * pass `asAdmin: true` to delete any row). Returns how many were
 * actually deleted vs skipped.
 */
export async function bulkDelete(
  userId: number,
  ids: number[],
  asAdmin: boolean,
) {
  const rows = await prisma.userBankList.findMany({
    where: { id: { in: ids.map((i) => BigInt(i)) } },
  });
  const ownIds = rows
    .filter((r) => asAdmin || r.userId === BigInt(userId))
    .map((r) => r.id);

  const result = await prisma.userBankList.deleteMany({
    where: { id: { in: ownIds } },
  });

  return {
    success: true,
    message: `${result.count} bank account(s) deleted`,
    data: { deleted: result.count, skipped: ids.length - Number(result.count) },
  };
}

export async function bankList() {
  if (!gatewayConfigured()) {
    return {
      success: true,
      message: "Bank list (static fallback)",
      data: { banks: STATIC_NGN_BANKS, source: "STATIC" },
    };
  }
  let banks: { name: string; code: string; active: boolean }[];
  try {
    banks = await paystack.listBanks();
  } catch {
    banks = STATIC_NGN_BANKS;
  }
  return {
    success: true,
    message: "Bank list fetched",
    data: { banks, source: "PAYSTACK" },
  };
}

export async function verifyAccount(accountNumber: string, bankCode: string) {
  if (!gatewayConfigured()) {
    throw BadRequest(
      "Account verification is unavailable (gateway not configured)",
      "GATEWAY_NOT_CONFIGURED",
    );
  }
  let resolved: { account_number: string; account_name: string };
  try {
    resolved = await paystack.resolveAccountNumber(accountNumber, bankCode);
  } catch {
    throw BadRequest(
      "Could not resolve this account number against the selected bank",
      "ACCOUNT_RESOLUTION_FAILED",
    );
  }
  return {
    success: true,
    message: "Account resolved",
    data: {
      accountNumber: resolved.account_number ?? accountNumber,
      accountName: resolved.account_name,
      bankCode,
    },
  };
}

// -- Aggregate export (matches the `{ bankService as svc }` import convention) --

export const bankService = {
  addBankAccount,
  listForUser,
  getById,
  bulkDelete,
  bankList,
  verifyAccount,
  addBankSchema,
  bulkDeleteSchema,
};
