import { DefenseInDepthBox } from "just-bash";

/** The shell blocks parts of the runtime while a command runs; `work` still gets them. */
export function outsideShellGuard<T>(work: () => Promise<T>): Promise<T> {
  return DefenseInDepthBox.runTrustedAsync(work);
}
