import { type JSX, Show } from "solid-js";
import { Icon, type IconName } from "./Icon.tsx";

interface Props {
  id?: string;
  title: string;
  description?: string;
  icon?: IconName;
  actions?: JSX.Element;
  children: JSX.Element;
}

export function SettingsSection(props: Props) {
  return (
    <section
      id={props.id}
      class="@container scroll-mt-28 border-line border-t py-8 max-md:py-7 first:border-t-0 first:pt-0"
    >
      <div class="grid gap-5 @3xl:grid-cols-[13rem_minmax(0,1fr)] @3xl:gap-12">
        <div class="min-w-0">
          <h2 class="flex items-start gap-2 font-semibold text-ink text-ui-lg">
            <Show when={props.icon}>
              {(icon) => (
                <Icon
                  class="mt-0.5 h-[15px] w-[15px] flex-none text-ink-subtle"
                  name={icon()}
                />
              )}
            </Show>
            <span>{props.title}</span>
          </h2>
          <Show when={props.description}>
            <p class="mt-1.5 text-ink-subtle text-ui-sm leading-relaxed">
              {props.description}
            </p>
          </Show>
          <Show when={props.actions}>
            <div class="mt-3">{props.actions}</div>
          </Show>
        </div>
        <div class="@container min-w-0">{props.children}</div>
      </div>
    </section>
  );
}
