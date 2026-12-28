import {
  type AgentTool,
  type AIProvider,
  bashTool,
  createAgent,
  type Step,
} from "@vektorapp/agent";

/** A kitchen helper: two tools of its own, a shell, and a limit on how long it may keep going. */
export function createPantryAgent(provider: AIProvider, pantry: Record<string, number>) {
  const checkPantry: AgentTool = {
    name: "check_pantry",
    description: "Tell how much of each ingredient is in stock.",
    parameters: { type: "object", properties: {} },
    run: () => pantry,
  };
  const takeFromPantry: AgentTool = {
    name: "take",
    description: "Take some of an ingredient.",
    parameters: {
      type: "object",
      properties: { ingredient: { type: "string" }, amount: { type: "number" } },
      required: ["ingredient", "amount"],
    },
    run({ ingredient, amount }) {
      const name = String(ingredient);
      const stock = pantry[name] ?? 0;
      if (typeof amount !== "number" || amount > stock) {
        throw new Error(`There are only ${stock} ${name} left.`);
      }
      pantry[name] = stock - amount;
      return { left: pantry[name] };
    },
  };

  const maxToolRounds = 20;
  const stopLongTurns: Step = {
    name: "stop-long-turns",
    applies: (turn) =>
      turn.messages.at(-1)?.role === "tool" &&
      turn.added().filter((message) => message.tool_calls).length >= maxToolRounds,
    async run(turn) {
      const content = "This takes too long, let us start over.";
      await turn.say(content);
      turn.messages.push({ role: "assistant", content });
      turn.finished = true;
    },
  };

  return createAgent({
    provider,
    instructions: "You help in a kitchen. Look at the pantry before you suggest a dish.",
    tools: [checkPantry, takeFromPantry, bashTool()],
    fetch,
    workspace: { fetch, loadShell: () => import("just-bash") },
    steps: [stopLongTurns],
  });
}

// bun example/pantry.ts <ollama url> <model> <question>
if (import.meta.main) {
  const [baseUrl, model, question] = process.argv.slice(2);
  if (!baseUrl || !model || !question) {
    throw new Error("usage: bun example/pantry.ts <ollama url> <model> <question>");
  }
  const agent = createPantryAgent(
    { provider: "ollama", baseUrl, model },
    { eggs: 6, flour: 500 },
  );
  const session = await agent.session();
  await session.prompt([{ role: "user", content: question }], {
    onEvent(event) {
      if (event.type === "text") process.stdout.write(event.text);
      if (event.type === "tool_call") console.info(`[${event.toolName}]`);
    },
  });
}
