import type pg from "pg";
import type { DeliveryConfiguration } from "./delivery-configuration.js";

/** Runs even with all outbound features disabled; it holds no sender credentials. */
export function createDeliveryReconciliation(
  pool: pg.Pool,
  configuration: Pick<DeliveryConfiguration, "project" | "digest">,
  onFailure: () => void,
  /** Runs after each round and reports its own failures (action-effects.ts). */
  keepEffects: () => Promise<void> = () => Promise.resolve(),
) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  async function reconcile(): Promise<void> {
    await pool.query("select public.delivery_reconcile($1,$2)", [
      configuration.project,
      configuration.digest,
    ]);
    await keepEffects();
  }
  return {
    async start(): Promise<void> {
      await reconcile();
      timer = setInterval(() => {
        if (running !== undefined) return;
        running = reconcile()
          .catch(onFailure)
          .finally(() => {
            running = undefined;
          });
      }, 10_000);
      timer.unref();
    },
    async stop(): Promise<void> {
      clearInterval(timer);
      await running;
    },
  };
}
