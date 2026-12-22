import { createInterface } from "node:readline";

/** An ACP agent over stdin and stdout; the first word of a prompt's last line picks what it does. */
type Message = { id?: number; method?: string; params?: unknown; result?: unknown };

const send = (message: object) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (body: object) =>
  send({ method: "session/update", params: { sessionId: "one", update: body } });
const say = (text: string) =>
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

let cancelTurn = () => {};
let answerPermission = (_result: unknown) => {};

async function prompt(text: string): Promise<string> {
  const [command, argument] = text
    .slice(text.lastIndexOf("\n") + 1)
    .replace(/^\w+: /, "")
    .split(" ");
  if (command === "exit") process.exit(1);
  if (command === "refuse") return "refusal";
  if (command === "wait") {
    say("waiting");
    await new Promise<void>((resolve) => {
      cancelTurn = resolve;
    });
    return "cancelled";
  }
  if (command === "edit") {
    const toolCall = {
      toolCallId: "t1",
      title: "Edit",
      kind: "edit",
      locations: [{ path: argument }],
    };
    update({ sessionUpdate: "tool_call", ...toolCall, rawInput: { path: argument } });
    const answer = new Promise<unknown>((resolve) => {
      answerPermission = resolve;
    });
    send({
      id: 99,
      method: "session/request_permission",
      params: {
        toolCall,
        options: [
          { optionId: "yes", kind: "allow_once" },
          { optionId: "no", kind: "reject_once" },
        ],
      },
    });
    const { outcome } = (await answer) as { outcome: { optionId: string } };
    const allowed = outcome.optionId === "yes";
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: allowed ? "completed" : "failed",
      content: [{ type: "diff", path: argument, newText: "" }],
    });
    say(allowed ? "edited" : "refused");
    return "end_turn";
  }
  update({
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "hm" },
  });
  say(`echo ${command}`);
  return "end_turn";
}

process.stdout.write("starting up\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line) as Message;
  if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
  else if (method === "session/new") send({ id, result: { sessionId: "one" } });
  else if (method === "session/cancel") cancelTurn();
  else if (method === "session/prompt") {
    const [{ text }] = (params as { prompt: Array<{ text: string }> }).prompt;
    void prompt(text).then((stopReason) => send({ id, result: { stopReason } }));
  } else if (id === 99) answerPermission(result);
}
