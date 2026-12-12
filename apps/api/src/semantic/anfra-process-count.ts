/** The most anfra processes the api spreads queries over. */
export const ANFRA_PROCESSES_MAX = 16;

/**
 * How many anfra processes serve this api: ANFRA_PROCESSES, which compose
 * sets from the same MB_ANFRA_PROCESSES as anfra's replicas and mb sizing
 * derives from anfra's cores, else one. The page read sizes its lanes from it;
 * the addresses themselves come from ANFRA_URL's host (anfra-processes.ts).
 */
export function anfraProcessCount(
  environment: Readonly<Record<string, string | undefined>>,
): number {
  const raw = environment.ANFRA_PROCESSES;
  if (raw === undefined || raw === "") return 1;
  if (!/^[1-9][0-9]*$/u.test(raw) || Number(raw) > ANFRA_PROCESSES_MAX)
    throw new Error(
      `ANFRA_PROCESSES must be an integer from 1 to ${String(ANFRA_PROCESSES_MAX)}`,
    );
  return Number(raw);
}

export const ANFRA_PROCESSES = anfraProcessCount(process.env);
