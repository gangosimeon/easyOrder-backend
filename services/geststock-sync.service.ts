import { isIntegrationEnabled } from '@/lib/integration-crypto';
import { Logger } from '@/lib/logger';
import SyncState from '@/models/syncstate.model';
import { GeststockLinkRepository, type GeststockLinkView } from '@/repositories/geststock-link.repository';
import type { CatalogConsumerService } from '@/services/catalog-consumer.service';
import type { GeststockOrderSync } from '@/services/geststock-order.service';
import { linkCredentials } from '@/services/geststock-link.service';

/**
 * Passage de synchronisation du catalogue GestStock (lot 3, J7 ; plan § 29.4 Q3 : processus dédié, distinct du
 * conteneur Next.js). Lancé en boucle par `scripts/geststock-sync-worker.ts`.
 *
 * Pour chaque liaison `ACTIVE`, dans l'ordre :
 * 1. état de synchronisation créé s'il est absent, en `SNAPSHOT_REQUIRED` : le premier cycle copie le catalogue
 *    existant par l'instantané (le flux ne contient que les changements postérieurs à l'activation, v12-D3) ;
 *    un état existant n'est jamais modifié ;
 * 2. `PAUSED` (liaison suspendue chez GestStock, 403) remis en `IDLE` après {@link PAUSE_RECHECK_MS} : la reprise
 *    est constatée au cycle suivant, ou la pause reposée ;
 * 3. consommateur du flux (bail par liaison : plusieurs processus peuvent tourner sans double traitement), puis
 *    images ;
 * 4. commandes (lot 5) : envoi des commandes en attente, annulations, suivi des statuts. Sans bail : un seul
 *    processus de synchronisation doit tourner (un double envoi reste sans effet : GestStock est idempotent par
 *    commande).
 *
 * Désactivé sauf si `GESTSTOCK_SYNC_ENABLED=true` **et** l'intégration activée (`GESTSTOCK_INTEGRATION_ENABLED`).
 * Une erreur sur une liaison est journalisée et n'arrête pas le passage. Un budget borne la durée du passage :
 * vérifié avant chaque liaison, une liaison commencée est menée à son terme.
 */

/** Délai avant de revérifier une liaison mise en pause (403 LINK_SUSPENDED ou COMPANY_SUSPENDED). */
export const PAUSE_RECHECK_MS = 15 * 60_000;

/** Budget par défaut d'un passage. */
export const DEFAULT_PASS_BUDGET_MS = 50_000;

export function isSyncEnabled(): boolean {
  return process.env.GESTSTOCK_SYNC_ENABLED?.trim() === 'true' && isIntegrationEnabled();
}

export interface SyncPassReport {
  enabled: boolean;
  /** Liaisons actives trouvées. */
  links: number;
  /** Liaisons traitées sans erreur. */
  processed: number;
  failed: number;
  /** Passage arrêté par le budget : les liaisons restantes passent au tour suivant. */
  stoppedByBudget: boolean;
}

export interface SyncRunnerDeps {
  consumer: Pick<CatalogConsumerService, 'consume' | 'consumeImages'>;
  /** Commandes (lot 5) : envoi, annulations et suivi, après le catalogue. */
  orders?: Pick<GeststockOrderSync, 'run'>;
  links?: Pick<GeststockLinkRepository, 'listActive'>;
  now?: () => number;
}

export class GeststockSyncRunner {
  private readonly consumer: SyncRunnerDeps['consumer'];
  private readonly orders: SyncRunnerDeps['orders'];
  private readonly links: Pick<GeststockLinkRepository, 'listActive'>;
  private readonly now: () => number;

  constructor(deps: SyncRunnerDeps) {
    this.consumer = deps.consumer;
    this.orders = deps.orders;
    this.links = deps.links ?? new GeststockLinkRepository();
    this.now = deps.now ?? Date.now;
  }

  async runOnce(budgetMs: number = DEFAULT_PASS_BUDGET_MS): Promise<SyncPassReport> {
    const report: SyncPassReport = { enabled: false, links: 0, processed: 0, failed: 0, stoppedByBudget: false };
    if (!isSyncEnabled()) return report;
    report.enabled = true;

    const started = this.now();
    const links = await this.links.listActive();
    report.links = links.length;

    for (const link of links) {
      if (this.now() - started >= budgetMs) {
        report.stoppedByBudget = true;
        break;
      }
      try {
        await this.syncLink(link);
        report.processed += 1;
      } catch (err) {
        report.failed += 1;
        Logger.error(`Synchronisation GestStock — liaison ${link.linkId} : échec du cycle (${(err as Error)?.message ?? err}).`, {
          shopId: link.shopId,
        });
      }
    }
    return report;
  }

  private async syncLink(link: GeststockLinkView): Promise<void> {
    await ensureSyncState(link.linkId);
    // Une liaison en pause n'est pas touchée avant le délai : toute écriture (bail du consommateur compris)
    // rafraîchirait `updatedAt`, qui date la mise en pause.
    if (!(await resumePausedIfDue(link.linkId, new Date(this.now() - PAUSE_RECHECK_MS)))) return;
    const input = {
      linkId: link.linkId,
      shopId: link.shopId,
      credentials: linkCredentials(link.shopId, link.linkId),
      expectedCurrency: link.currency,
    };
    await this.consumer.consume(input);
    await this.consumer.consumeImages(input);
    // Après le catalogue : les prix validés reçus dans ce cycle servent déjà aux commandes créées ensuite.
    await this.orders?.run(input);
  }
}

// --- Boucle du processus dédié ----------------------------------------------------------------------------

/** Intervalle minimal entre deux passages (protège les limites de débit de GestStock). */
const MIN_INTERVAL_MS = 15_000;
const DEFAULT_INTERVAL_MS = 60_000;

/** Intervalle (`GESTSTOCK_SYNC_INTERVAL_SECONDS`, 60 s par défaut, 15 s au moins) et budget d'un passage. */
export function syncTimingFromEnv(env: Record<string, string | undefined> = process.env): { intervalMs: number; budgetMs: number } {
  const seconds = (name: string): number | undefined => {
    const value = env[name]?.trim();
    return value && /^\d+$/.test(value) && Number(value) > 0 ? Number(value) * 1000 : undefined;
  };
  const interval = seconds('GESTSTOCK_SYNC_INTERVAL_SECONDS');
  return {
    intervalMs: interval === undefined ? DEFAULT_INTERVAL_MS : Math.max(interval, MIN_INTERVAL_MS),
    budgetMs: seconds('GESTSTOCK_SYNC_BUDGET_SECONDS') ?? DEFAULT_PASS_BUDGET_MS,
  };
}

export interface SyncLoopOptions {
  runner: Pick<GeststockSyncRunner, 'runOnce'>;
  intervalMs: number;
  budgetMs: number;
  /** Arrêt demandé (SIGTERM du conteneur) : la boucle finit le passage en cours puis s'arrête. */
  signal: AbortSignal;
  /** Attente interrompue par `signal`. */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** Un passage, puis une attente, jusqu'à l'arrêt demandé. Une erreur d'un passage est journalisée, jamais fatale. */
export async function runSyncLoop(options: SyncLoopOptions): Promise<void> {
  let reportedDisabled = false;
  while (!options.signal.aborted) {
    try {
      const report = await options.runner.runOnce(options.budgetMs);
      if (!report.enabled) {
        if (!reportedDisabled) Logger.info('Synchronisation GestStock désactivée (GESTSTOCK_SYNC_ENABLED) : en attente.');
        reportedDisabled = true;
      } else {
        reportedDisabled = false;
        if (report.links > 0) {
          const log = report.failed > 0 ? Logger.warn : Logger.info;
          log.call(Logger, `Synchronisation GestStock : ${report.processed}/${report.links} liaison(s) traitée(s), ${report.failed} en échec${report.stoppedByBudget ? ', budget atteint' : ''}.`);
        }
      }
    } catch (err) {
      Logger.error(`Synchronisation GestStock : passage interrompu (${(err as Error)?.message ?? err}).`);
    }
    if (options.signal.aborted) break;
    await options.sleep(options.intervalMs, options.signal);
  }
}

/** Attente interrompue par l'arrêt du processus. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Crée l'état d'une nouvelle liaison en `SNAPSHOT_REQUIRED` ; sans effet sur un état existant. */
async function ensureSyncState(linkId: string): Promise<void> {
  try {
    await SyncState.updateOne(
      { linkId },
      {
        $setOnInsert: {
          after: 0, acknowledgedSeq: 0, status: 'SNAPSHOT_REQUIRED',
          leaseOwner: null, leaseUntil: null, blockedReason: null, blockedEventSeq: null, nextAttemptAt: null,
        },
      },
      // Sans horodatage : un état existant reste strictement inchangé (`updatedAt` date la mise en pause).
      { upsert: true, timestamps: false }
    );
  } catch (err) {
    // E11000 : créé au même instant par un autre processus.
    if ((err as { code?: number }).code !== 11000) throw err;
  }
}

/**
 * `false` si la liaison est en pause depuis moins longtemps que `before` (rien à faire ce tour-ci). En pause depuis
 * plus longtemps, sans bail actif : remise en `IDLE` (curseur conservé), `true`. Autres statuts : `true`.
 */
async function resumePausedIfDue(linkId: string, before: Date): Promise<boolean> {
  const state = await SyncState.findOne({ linkId }).select('status updatedAt').lean();
  if (state?.status !== 'PAUSED') return true;
  if (state.updatedAt > before) return false;
  const result = await SyncState.updateOne(
    {
      linkId,
      status: 'PAUSED',
      updatedAt: { $lte: before },
      $or: [{ leaseOwner: null }, { leaseUntil: { $lt: new Date() } }],
    },
    { $set: { status: 'IDLE' } }
  );
  if (result.modifiedCount === 0) return false;
  Logger.info(`Synchronisation GestStock — liaison ${linkId} : pause levée, reprise vérifiée au cycle.`);
  return true;
}
