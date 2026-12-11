import { AsyncLocalStorage } from "node:async_hooks";
import type { FetchFn } from "./anilist";

type Call = { requests: number; ambiguities: number };
type Totals = Call & { calls: number; errors: number; durationMs: number };

/** One set per hosted process. Keys come from registrations, never from the request. */
export class Metrics {
  readonly tools: Record<string, Totals> = Object.create(null);
  readonly oauth = { consentPages: 0, tokensIssued: 0 };
  private readonly active = new AsyncLocalStorage<Call>();

  ambiguity() {
    const call = this.active.getStore();
    if (call) call.ambiguities++;
  }

  countRequests(send: FetchFn): FetchFn {
    return (url, init) => {
      const call = this.active.getStore();
      if (call) call.requests++;
      return send(url, init);
    };
  }

  async measure<T extends { isError?: boolean }>(name: string, run: () => Promise<T>): Promise<T> {
    const call = { requests: 0, ambiguities: 0 };
    const start = performance.now();
    let failed = true;
    try {
      const result = await this.active.run(call, run);
      failed = !!result.isError;
      return result;
    } finally {
      const totals = this.tools[name] ??= { calls: 0, errors: 0, durationMs: 0, requests: 0, ambiguities: 0 };
      totals.calls++;
      if (failed) totals.errors++;
      totals.durationMs += Math.round(performance.now() - start);
      totals.requests += call.requests;
      totals.ambiguities += call.ambiguities;
    }
  }
}
