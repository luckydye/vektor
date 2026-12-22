type Request = { messages: Array<{ role: string; content?: string }>; tools?: unknown[] };

const encoder = new TextEncoder();

/** Stands in for Ollama: thinks, runs a command ("Run: …" names it), then answers; "wait" keeps it answering. */
export function startFakeModel(): { url: string; stop(): void } {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    async fetch(request) {
      const { messages, tools } = (await request.json()) as Request;
      const question = messages.findLast(
        ({ role, content }) => role === "user" && !content?.startsWith("Context for"),
      );
      async function* reply() {
        if (!tools?.length) {
          yield { content: "ok" };
        } else if (question?.content?.includes("wait")) {
          yield { content: "Still working" };
          await Bun.sleep(30_000);
        } else if (messages.at(-1)?.role === "tool") {
          yield { content: "The command " };
          await Bun.sleep(500);
          yield { content: "worked." };
        } else {
          yield { thinking: "Weighing the options" };
          await Bun.sleep(1_500);
          const asked = question?.content?.split("Run: ")[1]?.split("\n")[0];
          const command = {
            name: "bash",
            arguments: { command: asked ?? "echo from-the-shell" },
          };
          yield { tool_calls: [{ function: command }] };
        }
      }
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          const send = (line: object) =>
            controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
          try {
            for await (const message of reply()) send({ message });
            send({ message: {}, done: true });
            controller.close();
          } catch {}
        },
      });
      return new Response(body);
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => void server.stop(true) };
}
