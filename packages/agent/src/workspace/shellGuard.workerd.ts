/** On Workers the shell has no Node.js to guard and blocks nothing. */
export function outsideShellGuard<T>(work: () => Promise<T>): Promise<T> {
  return work();
}
