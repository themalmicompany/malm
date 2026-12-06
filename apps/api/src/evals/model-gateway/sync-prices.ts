import { openDatabase } from '../../database/connection.ts';
import { syncPrices } from './prices.ts';
import { modelPriceSyncSchema } from './prices.schema.ts';

if (import.meta.main) {
  const url = process.env['MODEL_DATABASE_URL'];
  if (!url) {
    throw new Error('MODEL_DATABASE_URL is required.');
  }
  const db = openDatabase(url);
  try {
    console.log(
      JSON.stringify(
        await syncPrices(db, { mode: modelPriceSyncSchema.parse(process.env['MODEL_PRICE_SYNC']) }),
      ),
    );
  } finally {
    await db.$client.end();
  }
}
