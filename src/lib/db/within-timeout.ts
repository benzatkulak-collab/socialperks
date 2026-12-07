/**
 * Give up on a database call that has not answered in time.
 *
 * The connection has a connect timeout but no statement timeout, so a query
 * can hang. A route a person waits on gives up first, and answers 503 with
 * Retry-After inside the platform's own time limit (Netlify's default is 10
 * seconds). A write given up on may still commit later, so whatever calls this
 * must be safe to repeat, or must not have handed anything out yet.
 */
export function withinTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms} ms`)), ms);
    // Never keep a process alive just to give up on a query.
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([work, gaveUp]).finally(() => clearTimeout(timer));
}
