import { prisma } from "./lib/prisma.js";
import bcrypt from "bcryptjs";
import { randomUUID } from "crypto";
import Decimal from "decimal.js";

export async function seedSupportedCurrencies() {
  const currencies = [
    {
      code: "NGN",
      name: "Nigerian Naira",
      symbol: "₦",
      rate: "1",
      defaultEligible: true,
    },
    {
      code: "USD",
      name: "US Dollar",
      symbol: "$",
      rate: "1550",
      defaultEligible: true,
    },
    {
      code: "GBP",
      name: "British Pound",
      symbol: "£",
      rate: "1950",
      defaultEligible: false,
    },
    {
      code: "EUR",
      name: "Euro",
      symbol: "€",
      rate: "1680",
      defaultEligible: false,
    },
    {
      code: "GHS",
      name: "Ghanaian Cedi",
      symbol: "?",
      rate: "105",
      defaultEligible: false,
    },
  ];
  for (const c of currencies) {
    await prisma.supportedCurrency.upsert({
      where: { code: c.code },
      create: {
        code: c.code,
        name: c.name,
        symbol: c.symbol,
        exchangeRate: new Decimal(c.rate).toDP(8),
        active: true,
        defaultEligible: c.defaultEligible,
        decimalPlaces: 2,
      },
      update: { active: true },
    });
  }
  console.log("[seed] currencies ready");
}

export async function seedSuperAdmin() {
  const email = process.env.SUPER_ADMIN_EMAIL;
  const password = process.env.SUPER_ADMIN_PASSWORD;
  if (!email || !password) {
    console.log(
      "[seed] SUPER_ADMIN_EMAIL/PASSWORD not set - skipping super admin",
    );
    return;
  }
  const existing = await prisma.user.findFirst({
    where: { role: "SUPER_USER" },
  });
  if (existing) {
    console.log("[seed] super admin already exists");
    return;
  }
  const username = process.env.SUPER_ADMIN_USERNAME ?? "superadmin";
  const admin = await prisma.user.create({
    data: {
      userUuid: randomUUID(),
      email,
      username,
      password: await bcrypt.hash(password, 10),
      role: "SUPER_USER",
      accountType: "PERSONAL",
      kycTier: "TIER_3",
      kycStatus: "APPROVED",
      enabled: true,
      emailVerified: true,
      record: {
        create: {
          firstName: "Super",
          lastName: "Admin",
          profileComplete: true,
          referralCode: randomUUID().slice(0, 8).toUpperCase(),
        },
      },
      settings: { create: {} },
    },
  });
  console.log(`[seed] super admin created: ${admin.username} (${admin.email})`);
}

export async function seedDefaultFeeConfigs() {
  const cardFees: [string, string, string, string][] = [
    ["NGN", "VIRTUAL", "100", "Standard virtual card issuance"],
    ["NGN", "PREMIUM", "500", "Premium virtual card issuance"],
    ["USD", "VIRTUAL", "1", "Standard virtual card issuance (USD)"],
    ["USD", "PREMIUM", "5", "Premium virtual card issuance (USD)"],
  ];
  for (const [currency, type, amount, description] of cardFees) {
    await prisma.cardFeeConfig.upsert({
      where: {
        currencyCode_cardType: { currencyCode: currency, cardType: type },
      },
      create: {
        currencyCode: currency,
        cardType: type,
        feeAmount: new Decimal(amount).toDP(4),
        description,
        active: true,
      },
      update: {},
    });
  }
  const existing = await prisma.maintenanceFeeConfig.findFirst({
    where: { currencyCode: "NGN" },
  });
  if (!existing) {
    await prisma.maintenanceFeeConfig.create({
      data: {
        currencyCode: "NGN",
        feeType: "FLAT",
        feeAmount: new Decimal(50).toDP(4),
        isActive: true,
      },
    });
  }
  console.log("[seed] fee configs ready");
}

async function main() {
  await seedSupportedCurrencies();
  await seedSuperAdmin();
  await seedDefaultFeeConfigs();
  await prisma.$disconnect();
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
