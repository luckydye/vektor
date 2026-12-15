import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js";
import { canonicalPropertyKey } from "#documents/properties.ts";
import {
  formatFilterTerm,
  type QuerySegment,
  type QueryTerm,
  termAtCaret,
} from "#search/query.ts";

export interface QueryProperty {
  name: string;
}

interface Props {
  value: string;
  segments: QuerySegment[];
  properties: QueryProperty[];
  loadValues: (key: string, prefix: string, limit: number) => Promise<string[]>;
  placeholder?: string;
  onInput: (value: string) => void;
  onEnter?: () => void;
}

const FIELD =
  "w-full rounded-control border border-transparent py-3 pr-12 pl-12 text-base leading-normal max-md:h-[2.625rem] max-md:py-0 max-md:pr-10 max-md:pl-10 max-md:leading-[2.625rem]";

const SEGMENT_CLASS: Record<QuerySegment["kind"], string> = {
  text: "text-ink",
  key: "rounded-l bg-accent-soft font-medium text-accent-text",
  separator: "bg-accent-soft text-accent-text/70",
  value: "rounded-r bg-accent-soft text-ink",
  unsupported: "text-ink-subtle line-through",
};

const MAX_COMPLETIONS = 6;

interface Completion {
  term: string;
  key: string;
  value?: string;
}

export function SearchQueryInput(props: Props) {
  let mirror: HTMLDivElement | undefined;
  let input: HTMLInputElement | undefined;

  const [caret, setCaret] = createSignal(0);
  const [focused, setFocused] = createSignal(false);
  const [highlighted, setHighlighted] = createSignal(-1);
  const [dismissed, setDismissed] = createSignal(false);

  const sync = (target: HTMLInputElement) => {
    if (mirror) mirror.scrollLeft = target.scrollLeft;
    setCaret(target.selectionStart ?? target.value.length);
  };

  const term = createMemo<QueryTerm | null>(() =>
    focused() ? termAtCaret(props.value, caret()) : null,
  );

  const valueQuery = createMemo(
    () => {
      const current = term();
      if (dismissed() || !current || current.key === null) return undefined;
      const property = props.properties.find(
        (candidate) =>
          canonicalPropertyKey(candidate.name) ===
          canonicalPropertyKey(current.key ?? ""),
      );
      return property ? { key: property.name, prefix: current.typed } : undefined;
    },
    undefined,
    { equals: (a, b) => a?.key === b?.key && a?.prefix === b?.prefix },
  );
  const [values, setValues] = createSignal<{ key: string; values: string[] }>();
  createEffect(
    on(valueQuery, (query) => {
      if (!query) return;
      props.loadValues(query.key, query.prefix, MAX_COMPLETIONS).then((loaded) => {
        if (valueQuery() === query) setValues({ key: query.key, values: loaded });
      });
    }),
  );

  const completions = createMemo<Completion[]>(() => {
    const current = term();
    if (dismissed() || !current) return [];
    const typed = current.typed.toLowerCase();

    if (current.key === null) {
      if (typed.length === 0) return [];
      return props.properties
        .filter((property) => property.name.toLowerCase().startsWith(typed))
        .slice(0, MAX_COMPLETIONS)
        .map((property) => ({ term: `${property.name}:`, key: property.name }));
    }

    const query = valueQuery();
    const loaded = values();
    if (!query || loaded?.key !== query.key) return [];
    return loaded.values
      .filter((value) => value.toLowerCase().startsWith(typed))
      .map((value) => ({
        term: formatFilterTerm(query.key, value),
        key: query.key,
        value,
      }));
  });

  const apply = (completion: Completion) => {
    const current = term();
    if (!current || !input) return;
    const next =
      props.value.slice(0, current.start) +
      completion.term +
      props.value.slice(current.end);
    props.onInput(next);
    setHighlighted(-1);

    const position = current.start + completion.term.length;
    input.value = next;
    input.setSelectionRange(position, position);
    setCaret(position);
    input.focus();
  };

  const onKeyDown = (event: KeyboardEvent & { currentTarget: HTMLInputElement }) => {
    const list = completions();

    if (event.key === "Escape" && list.length > 0) {
      event.preventDefault();
      setDismissed(true);
      setHighlighted(-1);
      return;
    }

    if (event.key === "ArrowDown" && list.length > 0) {
      event.preventDefault();
      setHighlighted((index) => (index + 1) % list.length);
      return;
    }

    if (event.key === "ArrowUp" && list.length > 0) {
      event.preventDefault();
      setHighlighted((index) => (index <= 0 ? list.length - 1 : index - 1));
      return;
    }

    if (event.key === "Tab" && list.length > 0 && !event.shiftKey) {
      event.preventDefault();
      apply(list[Math.max(highlighted(), 0)]);
      return;
    }

    if (event.key === "Enter") {
      const selected = list[highlighted()];
      if (selected) {
        event.preventDefault();
        apply(selected);
        return;
      }
      props.onEnter?.();
    }
  };

  return (
    <>
      <div
        ref={mirror}
        aria-hidden="true"
        class={`${FIELD} pointer-events-none absolute inset-0 overflow-hidden whitespace-pre`}
      >
        <For each={props.segments}>
          {(segment) => <span class={SEGMENT_CLASS[segment.kind]}>{segment.text}</span>}
        </For>
      </div>

      <input
        ref={input}
        value={props.value}
        onInput={(event) => {
          props.onInput(event.currentTarget.value);
          setDismissed(false);
          setHighlighted(-1);
          sync(event.currentTarget);
        }}
        onScroll={(event) => sync(event.currentTarget)}
        onKeyUp={(event) => sync(event.currentTarget)}
        onClick={(event) => sync(event.currentTarget)}
        onFocus={(event) => {
          setFocused(true);
          sync(event.currentTarget);
        }}
        onBlur={() => setTimeout(() => setFocused(false), 120)}
        type="text"
        enterkeyhint="search"
        placeholder={props.placeholder}
        spellcheck={false}
        autocapitalize="off"
        autocorrect="off"
        autocomplete="off"
        role="combobox"
        aria-expanded={completions().length > 0}
        aria-autocomplete="list"
        class={`${FIELD} relative bg-transparent text-transparent caret-ink selection:bg-accent-soft placeholder:text-ink-subtle focus:outline-none`}
        onKeyDown={onKeyDown}
      />

      <Show when={completions().length > 0}>
        {}
        <div class="absolute top-full left-11 z-20 mt-1 w-64 overflow-hidden rounded-card border border-line bg-surface py-1 shadow-e3">
          <For each={completions()}>
            {(completion, index) => (
              <button
                type="button"
                tabIndex={-1}
                onMouseDown={(event) => {
                  event.preventDefault();
                  apply(completion);
                }}
                onMouseEnter={() => setHighlighted(index())}
                class="flex w-full items-baseline gap-1 px-3 py-1.5 text-left text-ui-sm"
                classList={{
                  "bg-surface-selected": highlighted() === index(),
                  "hover:bg-surface-hover": highlighted() !== index(),
                }}
              >
                <span class="truncate font-medium text-accent-text">
                  {completion.key}:
                </span>
                <Show when={completion.value}>
                  <span class="truncate text-ink-muted">{completion.value}</span>
                </Show>
              </button>
            )}
          </For>
        </div>
      </Show>
    </>
  );
}
