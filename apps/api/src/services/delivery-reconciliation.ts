import type pg from "pg";
import type { DeliveryConfiguration } from "./delivery-configuration.js";

/** Runs even with all outbound features disabled; it holds no sender credentials. */
export function createDeliveryReconciliation(
  pool: pg.Pool,
  configuration: Pick<DeliveryConfiguration, "project" | "digest">,
  onFailure: () => void,
  /** Runs after each round, which never waits for it (action-effects.ts). */
  keepEffects: () => Promise<void> = () => Promise.resolve(),
) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  let keeping: Promise<void> | undefined;
  async function reconcile(): Promise<void> {
    // The second deletes what a stopped send kept to go on from, once that is over.
    await pool.query(
      "select public.delivery_reconcile($1,$2),public.action_send_continue_over($1,$2)",
      [configuration.project, configuration.digest],
    );
  }
  function keep(): void {
    keeping ??= keepEffects()
      .catch(onFailure)
      .finally(() => {
        keeping = undefined;
      });
  }
  return {
    async start(): Promise<void> {
      await reconcile();
      keep();
      timer = setInterval(() => {
        if (running !== undefined) return;
        running = reconcile()
          .catch(onFailure)
          .then(keep)
          .finally(() => {
            running = undefined;
          });
      }, 10_000);
      timer.unref();
    },
    async stop(): Promise<void> {
      clearInterval(timer);
      await running;
      await keeping;
    },
  };
}
