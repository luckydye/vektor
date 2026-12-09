import { createMemo, createSignal, For, Show } from "solid-js";
import { cn } from "#utils/cn.ts";
import { api, type PropertyFilter } from "#api/client.ts";
import { useQuery } from "#composeables/query.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import {
  canonicalPropertyKey,
  DATE_FILTER_KEY,
  DOCUMENT_TYPE_FILTER_KEY,
} from "#documents/properties.ts";
import "@atrium-ui/elements/calendar";
import "@atrium-ui/elements/popover";
import { documentTypeIcon } from "#documents/icons.ts";
import { Icon } from "./Icon.tsx";

interface Props {
  spaceId: string;
  value: PropertyFilter[];
  onInput?: (filters: PropertyFilter[]) => void;
  onSearch?: () => void;
}

const CHIP =
  "inline-flex h-8 items-center gap-1 whitespace-nowrap rounded-control border px-2 font-medium text-ui-sm transition-colors focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1";
const CHIP_IDLE =
  "cursor-pointer border-line bg-surface text-ink-muted hover:border-line-strong hover:bg-surface-hover hover:text-ink";
const CHIP_ACTIVE = "border-accent-line bg-accent-soft text-accent-text";
const CHIP_REMOVE =
  "-mr-1 flex-none rounded-full p-0.5 opacity-60 transition-opacity hover:opacity-100";

export function SearchFilters(props: Props) {
  const t = useTranslation();

  const activeDateFilter = createMemo(
    () => props.value.find((f) => f.key === DATE_FILTER_KEY)?.value ?? null,
  );

  const activeDateRange = createMemo(() => {
    const v = activeDateFilter();
    if (!v?.includes("/")) return null;
    const [start, end] = v.split("/");
    return { start: new Date(start), end: new Date(end) };
  });

  const dateRangeLabel = createMemo(() => {
    const range = activeDateRange();
    if (!range) return null;
    const fmt = (d: Date) =>
      d.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      });
    return `${fmt(range.start)} – ${fmt(range.end)}`;
  });

  function commit(filters: PropertyFilter[]) {
    props.onInput?.(filters);
    props.onSearch?.();
  }

  function onCalendarChange(e: Event) {
    const value = (e.target as HTMLElement & { value?: string }).value ?? "";
    const withoutDate = props.value.filter((f) => f.key !== DATE_FILTER_KEY);
    commit(value ? [...withoutDate, { key: DATE_FILTER_KEY, value }] : withoutDate);
  }

  function clearDateFilter(e: MouseEvent) {
    e.stopPropagation();
    commit(props.value.filter((f) => f.key !== DATE_FILTER_KEY));
  }

  const [expandedProperties, setExpandedProperties] = createSignal(new Set<string>());

  const { data: availableProperties } = useQuery({
    queryKey: createMemo(() => ["properties", props.spaceId]),
    queryFn: () => api.properties.get(props.spaceId),
  });

  const { data: typeValueList } = useQuery({
    queryKey: createMemo(() => [
      "property_values",
      props.spaceId,
      DOCUMENT_TYPE_FILTER_KEY,
    ]),
    queryFn: () => api.properties.values(props.spaceId, DOCUMENT_TYPE_FILTER_KEY),
  });
  const typeValues = createMemo(() => typeValueList()?.values ?? []);

  const [propertyValues, setPropertyValues] = createSignal(
    new Map<string, { values: string[]; hasMore: boolean }>(),
  );

  const filterableProperties = createMemo(
    () =>
      availableProperties()?.filter(
        (p) => canonicalPropertyKey(p.name) !== "title" && !p.name.startsWith("_"),
      ) ?? [],
  );

  const activePropertyFilters = createMemo(() =>
    props.value.filter(
      (f) => f.key !== DATE_FILTER_KEY && f.key !== DOCUMENT_TYPE_FILTER_KEY,
    ),
  );

  const isFilterFor = (filter: PropertyFilter, key: string, value: string | null) =>
    canonicalPropertyKey(filter.key) === canonicalPropertyKey(key) &&
    filter.value === value;

  const hasActiveFilter = (key: string, value: string | null) =>
    props.value.some((f) => isFilterFor(f, key, value));

  const removeFilterByKeyValue = (key: string, value: string | null) => {
    commit(props.value.filter((f) => !isFilterFor(f, key, value)));
  };

  const toggleFilter = (key: string, value: string | null) => {
    if (hasActiveFilter(key, value)) {
      removeFilterByKeyValue(key, value);
      return;
    }
    commit([...props.value, { key, value }]);
  };

  const toggleProperty = (name: string) => {
    const next = new Set(expandedProperties());
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setExpandedProperties(next);

    if (next.has(name) && !propertyValues().has(name)) {
      api.properties.values(props.spaceId, name, { limit: 20 }).then((result) => {
        setPropertyValues((current) => new Map(current).set(name, result));
      });
    }
  };

  return (
    <div class="flex select-none flex-wrap items-center gap-2">
      <a-popover-trigger class="group flex-none">
        <button
          type="button"
          slot="trigger"
          class={`${CHIP} cursor-pointer ${
            activeDateRange() ? `${CHIP_ACTIVE} hover:bg-accent-softer` : CHIP_IDLE
          }`}
        >
          <Icon class="h-3.5 w-3.5 flex-none opacity-60" name="date" />
          <span>{dateRangeLabel() ?? t("Modified")}</span>
          <Show
            when={activeDateRange()}
            fallback={
              <Icon class="-mr-1 h-3 w-3 flex-none opacity-40" name="chevron-down" />
            }
          >
            {/* biome-ignore lint/a11y/useFocusableInteractive: a nested control inside the chip trigger; the trigger itself takes the focus. */}
            {/* biome-ignore lint/a11y/useSemanticElements: a <button> here would nest inside the trigger <button>, which is invalid HTML. */}
            <span
              role="button"
              aria-label={t("Remove filter")}
              class={CHIP_REMOVE}
              onClick={clearDateFilter}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.stopPropagation();
                commit(props.value.filter((f) => f.key !== DATE_FILTER_KEY));
              }}
            >
              <Icon class="h-3 w-3" name="cancel" />
            </span>
          </Show>
        </button>

        <a-popover class="group" placements="bottom-start">
          <div class="w-max opacity-0 transition-opacity duration-100 group-[[enabled]]:opacity-100">
            <div class="origin-top-left scale-95 overflow-hidden rounded-panel border border-line bg-surface p-3 shadow-e3 transition-all duration-150 group-[[enabled]]:scale-100">
              <a-calendar
                mode="range"
                week-start="1"
                attr:value={activeDateFilter() ?? undefined}
                on:change={onCalendarChange}
                style={{
                  "--calendar-selected-bg": "var(--color-accent)",
                  "--calendar-selected-color": "white",
                  "--calendar-range-bg": "var(--color-accent-soft)",
                  "--calendar-hover-bg": "var(--color-surface-hover)",
                }}
              />
            </div>
          </div>
        </a-popover>
      </a-popover-trigger>

      <For each={typeValues()}>
        {(tv) => (
          <button
            type="button"
            aria-pressed={hasActiveFilter(DOCUMENT_TYPE_FILTER_KEY, tv)}
            onClick={() => toggleFilter(DOCUMENT_TYPE_FILTER_KEY, tv)}
            class={`${CHIP} cursor-pointer capitalize ${
              hasActiveFilter(DOCUMENT_TYPE_FILTER_KEY, tv)
                ? `${CHIP_ACTIVE} hover:bg-accent-softer`
                : CHIP_IDLE
            }`}
          >
            <Icon class="h-3.5 w-3.5 flex-none opacity-60" name={documentTypeIcon(tv)} />
            {tv}
          </button>
        )}
      </For>

      <For each={activePropertyFilters()}>
        {(filter) => (
          <div class={`${CHIP} ${CHIP_ACTIVE}`}>
            <span class="opacity-70">{filter.key}:</span>
            <span classList={{ "italic opacity-70": filter.value === null }}>
              {filter.value ?? t("any value")}
            </span>
            <button
              type="button"
              aria-label={t("Remove filter")}
              onClick={() => removeFilterByKeyValue(filter.key, filter.value)}
              class={`${CHIP_REMOVE} cursor-pointer`}
            >
              <Icon class="h-3 w-3" name="cancel" />
            </button>
          </div>
        )}
      </For>

      <Show when={filterableProperties().length > 0}>
        <a-popover-trigger class="group flex-none">
          <button
            type="button"
            slot="trigger"
            class={`${CHIP} cursor-pointer border-line-strong border-dashed bg-surface text-ink-subtle hover:border-accent-line hover:bg-surface-hover hover:text-ink`}
          >
            <Icon class="h-3.5 w-3.5 flex-none" name="add" />
            <span>{t("Filter")}</span>
          </button>

          <a-popover class="group" placements="bottom-start">
            <div class="w-max opacity-0 transition-opacity duration-100 group-[[enabled]]:opacity-100">
              <div class="w-52 origin-top-left scale-95 overflow-hidden rounded-panel border border-line bg-surface shadow-e3 transition-all duration-150 group-[[enabled]]:scale-100">
                <div class="border-line border-b px-3 py-2">
                  <span class="font-medium text-ink-subtle text-ui-xs uppercase tracking-[0.08em]">
                    {t("Properties")}
                  </span>
                </div>
                <div class="max-h-64 overflow-y-auto py-1">
                  <For each={filterableProperties()}>
                    {(prop) => (
                      <div class="px-1">
                        <button
                          type="button"
                          onClick={() => toggleProperty(prop.name)}
                          class="menu-item"
                        >
                          <Icon
                            class={cn(
                              "h-3 w-3 flex-none text-ink-subtle transition-transform duration-150",
                              expandedProperties().has(prop.name) && "rotate-90",
                            )}
                            name="chevron-right-thin"
                          />
                          <span class="flex-1 truncate">{prop.name}</span>
                          <Show
                            when={
                              props.value.filter((f) => f.key === prop.name).length > 0
                            }
                          >
                            <span class="rounded-pill bg-surface-sunken px-1.5 py-0.5 text-ink-muted text-ui-xs">
                              {props.value.filter((f) => f.key === prop.name).length}
                            </span>
                          </Show>
                        </button>

                        <Show when={expandedProperties().has(prop.name)}>
                          <div class="mt-0.5 mb-1 ml-5 flex flex-col gap-0.5">
                            <For each={propertyValues().get(prop.name)?.values ?? []}>
                              {(val) => (
                                <button
                                  type="button"
                                  onClick={() => toggleFilter(prop.name, val)}
                                  class="block w-full rounded-sm px-2 py-1 text-left text-ui-sm transition-colors"
                                  classList={{
                                    "bg-surface-selected font-medium text-ink":
                                      hasActiveFilter(prop.name, val),
                                    "text-ink-muted hover:bg-surface-hover":
                                      !hasActiveFilter(prop.name, val),
                                  }}
                                >
                                  {val}
                                </button>
                              )}
                            </For>
                            <button
                              type="button"
                              onClick={() => toggleFilter(prop.name, null)}
                              class="block w-full rounded-sm px-2 py-1 text-left text-ui-sm italic transition-colors"
                              classList={{
                                "bg-surface-selected font-medium text-ink":
                                  hasActiveFilter(prop.name, null),
                                "text-ink-muted hover:bg-surface-hover": !hasActiveFilter(
                                  prop.name,
                                  null,
                                ),
                              }}
                            >
                              {t("any value")}
                            </button>
                            <Show when={propertyValues().get(prop.name)?.hasMore}>
                              <span class="px-2 text-ink-subtle text-ui-xs">
                                {t("More values…")}
                              </span>
                            </Show>
                          </div>
                        </Show>
                      </div>
                    )}
                  </For>
                </div>
              </div>
            </div>
          </a-popover>
        </a-popover-trigger>
      </Show>

      <Show when={props.value.length > 0}>
        <span aria-hidden="true" class="mx-1 h-4 w-px flex-none bg-line" />
        <button
          type="button"
          onClick={() => commit([])}
          class="button-ghost h-8 text-ui-sm"
        >
          {t("Clear all")}
        </button>
      </Show>
    </div>
  );
}
