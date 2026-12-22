import { createInterface } from "node:readline";
import type { PermissionPolicy } from "@vektorapp/agent/acp/process";

export function terminalConfirm(): PermissionPolicy["confirm"] {
  let queue: Promise<unknown> = Promise.resolve();
  return (question) => {
    if (!process.stdin.isTTY) return Promise.resolve(false);
    const answer = queue.then(
      () =>
        new Promise<boolean>((resolveAnswer) => {
          const rl = createInterface({ input: process.stdin, output: process.stderr });
          rl.question(`${question} [y/N] `, (text) => {
            rl.close();
            resolveAnswer(/^y(es)?$/i.test(text.trim()));
          });
        }),
    );
    queue = answer;
    return answer;
  };
}
