/**
 * On macOS (APFS) a reader that resolves a symlink at the instant rename(2)
 * replaces it can get EINVAL from readlink or stat; the next call succeeds.
 * Linux, where the server runs, does not show it. A call that fails with
 * EINVAL is made once more.
 */
export async function retryEinval<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EINVAL') throw e;
    return fn();
  }
}
