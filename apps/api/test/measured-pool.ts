import type pg from "pg";
import { BoundedPool } from "../src/services/bounded-pool.js";

type Connected = Parameters<pg.Pool["connect"]>[0];

export class MeasuredPool extends BoundedPool {
  readonly observations = { queued: 0, maxWaitMs: 0 };
  override connect(): Promise<pg.PoolClient>;
  override connect(callback: Connected): void;
  override connect(callback?: Connected): Promise<pg.PoolClient> | void {
    const queued = this.idleCount === 0 && this.totalCount >= this.options.max;
    const started = performance.now();
    const record = () => {
      if (queued) {
        this.observations.queued++;
        this.observations.maxWaitMs = Math.max(
          this.observations.maxWaitMs,
          performance.now() - started,
        );
      }
    };
    if (callback) {
      super.connect((error, client, release) => {
        record();
        callback(error, client, release);
      });
      return;
    }
    return super.connect().then(
      (client) => {
        record();
        return client;
      },
      (error: unknown) => {
        record();
        throw error;
      },
    );
  }
}
