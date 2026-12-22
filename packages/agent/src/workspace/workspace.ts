import { Bash, type CustomCommand } from "just-bash";
import type { AgentFetch } from "#agent-lib/types.ts";
import { shellFetch } from "./fetch.ts";
import { JavascriptRunner, type ScriptFunctions, type ScriptVm } from "./javascript.ts";
import { captureSnapshot, fingerprint, parseSnapshot, restoreFiles } from "./snapshot.ts";
import { unzipCommand, zipCommand, zipinfoCommand } from "./zip.ts";

export type WorkspaceOptions = {
  /** Serves `curl` and the scripts' `fetch`; it decides what the model may reach. */
  fetch: AgentFetch;
  /** Commands of the host, next to the usual ones. */
  commands?: CustomCommand[];
  /** Where `javascriptTool` runs its scripts, and what they can call. */
  javascript?: {
    vm: () => Promise<ScriptVm>;
    functions?: (bash: Bash) => ScriptFunctions;
  };
};

/** The files, shell and script VM an agent works with. Nothing in it touches the machine it runs on. */
export class Workspace {
  constructor(
    readonly bash: Bash,
    readonly javascript: JavascriptRunner | null,
    public savedFingerprint: string,
  ) {}

  static async open(
    options: WorkspaceOptions,
    snapshot?: Uint8Array | null,
  ): Promise<Workspace> {
    const state = snapshot ? parseSnapshot(snapshot) : undefined;
    const bash = new Bash({
      cwd: state?.cwd,
      env: state?.env,
      fetch: shellFetch(options.fetch),
      customCommands: [
        zipCommand,
        zipinfoCommand,
        unzipCommand,
        ...(options.commands ?? []),
      ],
    });
    if (state) await restoreFiles(bash, state);
    const javascript = options.javascript
      ? new JavascriptRunner({
          bash,
          fetch: options.fetch,
          vm: options.javascript.vm,
          functions: options.javascript.functions?.(bash) ?? {},
        })
      : null;
    return new Workspace(bash, javascript, await fingerprint(bash));
  }

  /** The files, directory and variables as opaque bytes, or null when nothing changed since the last one. */
  async takeSnapshot(): Promise<Uint8Array | null> {
    const current = await fingerprint(this.bash);
    if (current === this.savedFingerprint) return null;
    const snapshot = await captureSnapshot(this.bash);
    this.savedFingerprint = current;
    return snapshot;
  }

  dispose(): void {
    this.javascript?.dispose();
  }
}
