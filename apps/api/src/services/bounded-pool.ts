import pg from "pg";

type Connected = Parameters<pg.Pool["connect"]>[0];

export class BoundedPool extends pg.Pool {
  maxWaiting = Infinity;
  override connect(): Promise<pg.PoolClient>;
  override connect(callback: Connected): void;
  override connect(callback?: Connected): Promise<pg.PoolClient> | void {
    const queued = this.idleCount === 0 && this.totalCount >= this.options.max;
    if (queued && this.waitingCount >= this.maxWaiting) {
      const error = new Error("Database admission is full");
      if (callback) {
        queueMicrotask(() => {
          callback(error, undefined, () => {
            throw new Error("No connection was acquired");
          });
        });
        return;
      }
      return Promise.reject(error);
    }
    if (callback) {
      super.connect(callback);
      return;
    }
    return super.connect();
  }
}
