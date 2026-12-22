import { Index } from "solid-js";
import { IconButton } from "./IconButton.tsx";
import { SwitchToggle } from "./SwitchToggle.tsx";

export interface SidebarLayoutItem {
  id: string;
  label: string;
  visible: boolean;
}

interface Props {
  title: string;
  items: SidebarLayoutItem[];
  disabled?: boolean;
  onMove: (id: string, step: -1 | 1) => void;
  onToggle: (id: string, visible: boolean) => void;
}

export function SidebarLayoutEditor(props: Props) {
  return (
    <div>
      <p class="form-label">{props.title}</p>
      <ul class="divide-y divide-line overflow-hidden rounded-card border border-line">
        <Index each={props.items}>
          {(item, position) => (
            <li class="flex items-center gap-1 px-3 py-2">
              <span
                class="min-w-0 flex-1 truncate text-ui"
                classList={{
                  "text-ink": item().visible,
                  "text-ink-subtle": !item().visible,
                }}
              >
                {item().label}
              </span>
              <IconButton
                icon="chevron-down"
                label={`Move ${item().label} up`}
                class="[&_.svg-icon]:rotate-180"
                disabled={props.disabled || position === 0}
                onClick={() => props.onMove(item().id, -1)}
              />
              <IconButton
                icon="chevron-down"
                label={`Move ${item().label} down`}
                class="mr-2"
                disabled={props.disabled || position === props.items.length - 1}
                onClick={() => props.onMove(item().id, 1)}
              />
              <SwitchToggle
                value={item().visible}
                ariaLabel={`Show ${item().label}`}
                disabled={props.disabled}
                onInput={(visible) => props.onToggle(item().id, visible)}
              />
            </li>
          )}
        </Index>
      </ul>
    </div>
  );
}
