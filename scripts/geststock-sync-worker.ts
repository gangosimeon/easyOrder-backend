/**
 * Processus de synchronisation du catalogue GestStock (lot 3, J7 ; plan § 29.4 Q3 : conteneur dédié sur le VPS,
 * distinct du conteneur Next.js).
 *
 * Compilé en un seul fichier par `npm run build:worker` (`dist/geststock-sync-worker.cjs`), copié dans l'image Docker.
 * Lancement : `node geststock-sync-worker.cjs` (même image et mêmes variables que le service web).
 * En local : `npx tsx --env-file=.env.local scripts/geststock-sync-worker.ts`.
 *
 * Ne fait rien tant que `GESTSTOCK_SYNC_ENABLED` ne vaut pas `true` (et que l'intégration n'est pas activée).
 * Réglages : `GESTSTOCK_SYNC_INTERVAL_SECONDS` (60 par défaut), `GESTSTOCK_SYNC_BUDGET_SECONDS` (50 par défaut).
 * Arrêt (SIGTERM, SIGINT) : le passage en cours se termine, puis le processus se ferme.
 */
import mongoose from 'mongoose';

import { imageStoreFromEnv } from '@/lib/cloudinary-image-store';
import { connectDB } from '@/lib/db';
import { Logger } from '@/lib/logger';
import { CatalogConsumerService } from '@/services/catalog-consumer.service';
import { GeststockOrderSync } from '@/services/geststock-order.service';
import { geststockClient } from '@/services/geststock-link.service';
import { GeststockLinkRepository } from '@/repositories/geststock-link.repository';
import { GeststockSyncRunner, abortableSleep, runSyncLoop, syncTimingFromEnv } from '@/services/geststock-sync.service';

async function main(): Promise<void> {
  const controller = new AbortController();
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      Logger.info(`Synchronisation GestStock : ${signal} reçu, arrêt après le passage en cours.`);
      controller.abort();
    });
  }

  await connectDB();
  const imageStore = imageStoreFromEnv();
  if (!imageStore) Logger.warn('Synchronisation GestStock : Cloudinary non configuré, les images des produits ne seront pas copiées.');

  const consumer = new CatalogConsumerService(geststockClient, new GeststockLinkRepository(), imageStore);
  const { intervalMs, budgetMs } = syncTimingFromEnv();
  Logger.info(`Synchronisation GestStock démarrée : un passage toutes les ${intervalMs / 1000} s, budget ${budgetMs / 1000} s.`);

  await runSyncLoop({ runner: new GeststockSyncRunner({ consumer, orders: new GeststockOrderSync(geststockClient) }), intervalMs, budgetMs, signal: controller.signal, sleep: abortableSleep });

  await mongoose.disconnect();
  Logger.info('Synchronisation GestStock arrêtée.');
}

main().catch((err) => {
  Logger.error(`Synchronisation GestStock : arrêt sur erreur (${(err as Error)?.message ?? err}).`);
  process.exit(1);
});
