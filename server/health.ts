export type ReadinessCheck = () => boolean | Promise<boolean>;

export interface ReadinessReport {
  ready: boolean;
  checks: Record<string, "ok" | "fail">;
}

async function runCheck(check: ReadinessCheck, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    return (await Promise.race([Promise.resolve().then(check), timeout])) === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs all checks in parallel. A check that throws or exceeds the timeout counts as failed.
 * The result is cached and concurrent calls share one run, because the endpoint is public.
 */
export function createReadinessProbe(
  checks: Record<string, ReadinessCheck>,
  { timeoutMs = 3000, cacheMs = 10000 } = {}
): () => Promise<ReadinessReport> {
  let cached: { at: number; report: Promise<ReadinessReport> } | null = null;

  const run = async (): Promise<ReadinessReport> => {
    const entries = await Promise.all(
      Object.entries(checks).map(
        async ([name, check]) => [name, (await runCheck(check, timeoutMs)) ? "ok" : "fail"] as const
      )
    );
    return {
      ready: entries.every(([, state]) => state === "ok"),
      checks: Object.fromEntries(entries),
    };
  };

  return () => {
    if (!cached || Date.now() - cached.at >= cacheMs) {
      cached = { at: Date.now(), report: run() };
    }
    return cached.report;
  };
}
