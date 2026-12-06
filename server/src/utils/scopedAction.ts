import { onCleanup } from "solid-js";
import { type ActionOptions, Actions } from "#utils/actions.ts";

export function registerScopedAction(id: string, options: ActionOptions) {
  Actions.register(id, options);
  onCleanup(() => {
    if (Actions.get(id) === options) Actions.unregister(id);
  });
  return id;
}
