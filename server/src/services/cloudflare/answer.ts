/** How a call between objects ended; the runtime reports whatever is thrown across as a crash. */
export type Answer = { value: unknown } | { error: string };

export async function attempt(run: () => unknown): Promise<Answer> {
  try {
    return { value: (await run()) ?? null };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export function unwrapAnswer(answer: Answer): unknown {
  if ("error" in answer) throw new Error(answer.error);
  return answer.value;
}
