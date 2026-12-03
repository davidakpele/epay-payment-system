import { createApp } from './app';
import { seedSupportedCurrencies, seedSuperAdmin, seedDefaultFeeConfigs } from './seed';

const PORT = Number(process.env.PORT ?? 8029);

async function main() {
  if (process.env.SEED_ON_BOOT === 'true') {
    await seedSupportedCurrencies();
    await seedSuperAdmin();
    await seedDefaultFeeConfigs();
  }
  const app = createApp();
  app.listen(PORT, () => console.log(`epay-node listening on :${PORT}`));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
