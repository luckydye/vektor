import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import type { RunnerDescription } from "#runners/contract.ts";

export type SpaceRunner = {
  id: string;
  name: string;
  url: string;
  description: RunnerDescription;
  createdBy: string;
  createdAt: Date;
};

type CoreSpaceRunner = Omit<SpaceRunner, "createdAt"> & { createdAt: number };
type CoreSpaceRunnerWithSecret = CoreSpaceRunner & { secret: string };

function toSpaceRunner(row: CoreSpaceRunner): SpaceRunner {
  return { ...row, createdAt: new Date(row.createdAt * 1000) };
}

export async function listSpaceRunners(s: SpaceStore): Promise<SpaceRunner[]> {
  const rows = await invoke<CoreSpaceRunner[]>(s, "runners.list");
  return rows.map(toSpaceRunner);
}

/** The runners with the secret the server sends them, for handing them runs. */
export async function listSpaceRunnersWithSecrets(
  s: SpaceStore,
): Promise<Array<SpaceRunner & { secret: string }>> {
  const rows = await invoke<CoreSpaceRunnerWithSecret[]>(s, "runners.listWithSecrets");
  return rows.map((row) => ({ ...toSpaceRunner(row), secret: row.secret }));
}

/**
 * Registers a runner; its secret is returned only here. It runs jobs only
 * until it is described, which it can answer once it holds the secret.
 */
export async function createSpaceRunner(
  s: SpaceStore,
  input: { name: string; url: string; createdBy: string },
): Promise<{ runner: SpaceRunner; secret: string }> {
  const created = await invoke<CoreSpaceRunnerWithSecret>(
    s,
    "runners.create",
    { name: input.name, url: input.url },
    { userId: input.createdBy },
  );
  const { secret, ...runner } = created;
  return { runner: toSpaceRunner(runner), secret };
}

export async function setSpaceRunnerDescription(
  s: SpaceStore,
  id: string,
  description: RunnerDescription,
): Promise<void> {
  await invoke(s, "runners.setDescription", { id, description });
}

export async function deleteSpaceRunner(s: SpaceStore, id: string): Promise<boolean> {
  return invoke<boolean>(s, "runners.delete", { id });
}
