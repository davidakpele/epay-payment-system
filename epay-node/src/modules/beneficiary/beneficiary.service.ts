import { prisma } from "../../lib/prisma";
import { z } from "zod";
import { BadRequest, NotFound } from "../../common/errors";
import * as paystack from "../../common/services/paystack";

// -- Schemas ---------------------------------------------------

export const createBeneficiarySchema = z
  .object({
    beneficiaryType: z.enum(["USER", "BANK"]),
    beneficiaryName: z.string().min(2).max(150),
    currency: z.string().min(2).max(10).default("NGN"),
    accountNumber: z
      .string()
      .regex(/^\d{6,20}$/)
      .optional(),
    accountName: z.string().max(150).optional(),
    bankCode: z.string().max(20).optional(),
    bankName: z.string().max(150).optional(),
    recipientUsername: z.string().max(100).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.beneficiaryType === "USER" && !v.recipientUsername) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["recipientUsername"],
        message: "recipientUsername is required for USER beneficiaries",
      });
    }
    if (
      v.beneficiaryType === "BANK" &&
      (!v.accountNumber || !v.bankCode || !v.bankName)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["accountNumber"],
        message:
          "accountNumber, bankCode and bankName are required for BANK beneficiaries",
      });
    }
  });

export const updateBeneficiarySchema = z.object({
  beneficiaryName: z.string().min(2).max(150).optional(),
  currency: z.string().min(2).max(10).optional(),
  accountNumber: z
    .string()
    .regex(/^\d{6,20}$/)
    .optional(),
  accountName: z.string().max(150).optional(),
  bankCode: z.string().max(20).optional(),
  bankName: z.string().max(150).optional(),
  recipientUsername: z.string().max(100).optional(),
  isActive: z.boolean().optional(),
});

export const bulkDeleteSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(100),
});

// -- Helpers ---------------------------------------------------

function gatewayConfigured(): boolean {
  return Boolean(process.env.PAYSTACK_SECRET_KEY);
}

function toDto(x: {
  id: bigint;
  userId: bigint;
  beneficiaryType: string;
  beneficiaryName: string;
  currency: string;
  accountNumber: string | null;
  accountName: string | null;
  bankCode: string | null;
  bankName: string | null;
  recipientUsername: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: Number(x.id),
    userId: Number(x.userId),
    beneficiaryType: x.beneficiaryType,
    beneficiaryName: x.beneficiaryName,
    currency: x.currency,
    accountNumber: x.accountNumber,
    accountName: x.accountName,
    bankCode: x.bankCode,
    bankName: x.bankName,
    recipientUsername: x.recipientUsername,
    isActive: x.isActive,
    createdAt: x.createdAt,
    updatedAt: x.updatedAt,
  };
}

// -- Operations -------------------------------------------------

export async function create(
  userId: number,
  input: z.infer<typeof createBeneficiarySchema>,
) {
  let accountName = input.accountName ?? null;

  if (input.beneficiaryType === "USER") {
    const recipient = await prisma.user.findUnique({
      where: { username: input.recipientUsername! },
    });
    if (!recipient)
      throw NotFound("Recipient user does not exist in our system");
    if (Number(recipient.id) === userId)
      throw BadRequest(
        "You cannot add yourself as a beneficiary",
        "INVALID_INPUT",
      );
  } else if (input.beneficiaryType === "BANK" && gatewayConfigured()) {
    try {
      const resolved = await paystack.resolveAccountNumber(
        input.accountNumber!,
        input.bankCode!,
      );
      if (resolved?.account_name) accountName = resolved.account_name;
    } catch {
      throw BadRequest(
        "Could not verify this account number against the selected bank",
        "ACCOUNT_RESOLUTION_FAILED",
      );
    }
  }

  const existing = await prisma.beneficiary.findFirst({
    where: {
      userId: BigInt(userId),
      accountNumber: input.accountNumber ?? null,
      recipientUsername: input.recipientUsername ?? null,
    },
  });
  if (existing) {
    return {
      success: true,
      message: "Beneficiary already exists",
      data: toDto(existing),
    };
  }

  const created = await prisma.beneficiary.create({
    data: {
      userId: BigInt(userId),
      beneficiaryType: input.beneficiaryType,
      beneficiaryName: input.beneficiaryName,
      currency: input.currency.toUpperCase(),
      accountNumber: input.accountNumber ?? null,
      accountName,
      bankCode: input.bankCode ?? null,
      bankName: input.bankName ?? null,
      recipientUsername: input.recipientUsername ?? null,
    },
  });

  return { success: true, message: "Beneficiary added", data: toDto(created) };
}

export async function listAll(userId: number) {
  const rows = await prisma.beneficiary.findMany({
    where: { userId: BigInt(userId) },
    orderBy: { id: "desc" },
  });
  return {
    success: true,
    message: "Beneficiaries fetched",
    data: rows.map(toDto),
  };
}

export async function getById(id: bigint) {
  const row = await prisma.beneficiary.findUnique({ where: { id } });
  if (!row) throw NotFound("Beneficiary not found");
  return toDto(row);
}

export async function listByType(userId: number, type: string) {
  const t = type.toUpperCase();
  if (t !== "USER" && t !== "BANK")
    throw BadRequest("Invalid beneficiary type", "INVALID_INPUT");
  const rows = await prisma.beneficiary.findMany({
    where: { userId: BigInt(userId), beneficiaryType: t },
    orderBy: { id: "desc" },
  });
  return {
    success: true,
    message: "Beneficiaries fetched",
    data: rows.map(toDto),
  };
}

export async function search(userId: number, q: string) {
  const rows = await prisma.beneficiary.findMany({
    where: {
      userId: BigInt(userId),
      OR: [
        { beneficiaryName: { contains: q, mode: "insensitive" } },
        { recipientUsername: { contains: q, mode: "insensitive" } },
        { accountNumber: { contains: q } },
      ],
    },
    orderBy: { id: "desc" },
    take: 50,
  });
  return { success: true, message: "Search results", data: rows.map(toDto) };
}

export async function listByUsername(
  userId: number,
  recipientUsername: string,
) {
  const rows = await prisma.beneficiary.findMany({
    where: { userId: BigInt(userId), recipientUsername },
    orderBy: { id: "desc" },
  });
  return {
    success: true,
    message: "Beneficiaries fetched",
    data: rows.map(toDto),
  };
}

/** Re-resolve BANK beneficiary account details via Paystack. */
export async function verify(id: bigint) {
  const row = await prisma.beneficiary.findUnique({ where: { id } });
  if (!row) throw NotFound("Beneficiary not found");
  if (row.beneficiaryType !== "BANK") {
    throw BadRequest(
      "Only bank beneficiaries can be verified",
      "INVALID_INPUT",
    );
  }
  if (!gatewayConfigured() || !row.accountNumber || !row.bankCode) {
    return {
      success: true,
      message:
        "Verification unavailable (gateway not configured) - stored details returned",
      data: { ...toDto(row), verified: false },
    };
  }
  let resolved: { account_number: string; account_name: string };
  try {
    resolved = await paystack.resolveAccountNumber(
      row.accountNumber,
      row.bankCode,
    );
  } catch {
    throw BadRequest(
      "Could not resolve this account number against the bank",
      "ACCOUNT_RESOLUTION_FAILED",
    );
  }
  const updated = await prisma.beneficiary.update({
    where: { id },
    data: { accountName: resolved.account_name },
  });
  return {
    success: true,
    message: "Beneficiary account verified",
    data: { ...toDto(updated), verified: true },
  };
}

export async function update(
  id: bigint,
  input: z.infer<typeof updateBeneficiarySchema>,
) {
  const updated = await prisma.beneficiary.update({
    where: { id },
    data: {
      ...(input.beneficiaryName !== undefined
        ? { beneficiaryName: input.beneficiaryName }
        : {}),
      ...(input.currency !== undefined
        ? { currency: input.currency.toUpperCase() }
        : {}),
      ...(input.accountNumber !== undefined
        ? { accountNumber: input.accountNumber }
        : {}),
      ...(input.accountName !== undefined
        ? { accountName: input.accountName }
        : {}),
      ...(input.bankCode !== undefined ? { bankCode: input.bankCode } : {}),
      ...(input.bankName !== undefined ? { bankName: input.bankName } : {}),
      ...(input.recipientUsername !== undefined
        ? { recipientUsername: input.recipientUsername }
        : {}),
      ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
    },
  });
  return {
    success: true,
    message: "Beneficiary updated",
    data: toDto(updated),
  };
}

export async function remove(id: bigint) {
  await prisma.beneficiary.delete({ where: { id } });
  return { success: true, message: "Beneficiary deleted" };
}

export async function bulkDelete(
  userId: number,
  ids: number[],
  asAdmin: boolean,
) {
  const rows = await prisma.beneficiary.findMany({
    where: { id: { in: ids.map((i) => BigInt(i)) } },
  });
  const ownIds = rows
    .filter((r) => asAdmin || r.userId === BigInt(userId))
    .map((r) => r.id);
  const result = await prisma.beneficiary.deleteMany({
    where: { id: { in: ownIds } },
  });
  return {
    success: true,
    message: `${result.count} beneficiary(ies) deleted`,
    data: { deleted: result.count, skipped: ids.length - Number(result.count) },
  };
}

// -- Aggregate export (matches the `{ beneficiaryService as svc }` import convention) --

export const beneficiaryService = {
  create,
  listAll,
  getById,
  listByType,
  search,
  listByUsername,
  verify,
  update,
  remove,
  bulkDelete,
  createBeneficiarySchema,
  updateBeneficiarySchema,
  bulkDeleteSchema,
};
