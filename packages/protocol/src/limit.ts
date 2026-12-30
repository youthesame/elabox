/** Runs what it is given at most `n` at a time, in order. */
export function limiter(n: number) {
  let busy = 0;
  const waiting: (() => void)[] = [];
  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (busy >= n) await new Promise<void>((go) => waiting.push(go));
    else busy++;
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else busy--;
    }
  };
}
