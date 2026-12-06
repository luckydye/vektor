import { queryByText } from "@testing-library/dom";
import { createComponent, type JSX } from "solid-js";
import { afterEach, describe, expect, it } from "vitest";
import { type OverviewUser, UsersOverview } from "#components/UsersOverview.tsx";
import { renderWithLocale } from "./renderWithLocale.tsx";


const disposers: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

type Props = Record<string, unknown>;

function mount(props: Props) {
  const container = document.createElement("div");
  document.body.append(container);
  const unmount = renderWithLocale(
    () => createComponent(UsersOverview as (props: Props) => JSX.Element, props),
    container,
  );
  disposers.push(() => {
    unmount();
    container.remove();
  });
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function user(overrides: Partial<OverviewUser> = {}): OverviewUser {
  return {
    id: "u1",
    name: "Ada Lovelace",
    email: "ada@acme.test",
    groups: [],
    joined: "11 Feb 2026",
    ...overrides,
  };
}

describe("UsersOverview", () => {
  it("lists an account with its email, groups and join date", async () => {
    mount({ users: [user({ groups: ["vektor-admins"] })] });
    await settle();

    expect(queryByText(document.body, "Ada Lovelace")).toBeTruthy();
    expect(queryByText(document.body, "ada@acme.test")).toBeTruthy();
    expect(queryByText(document.body, "vektor-admins")).toBeTruthy();
    expect(queryByText(document.body, "11 Feb 2026")).toBeTruthy();
  });

  it("says the instance has no accounts only when it has answered", async () => {
    mount({ users: [], loading: true });
    await settle();
    expect(queryByText(document.body, "No accounts have signed in yet.")).toBeNull();

    mount({ users: [] });
    await settle();
    expect(queryByText(document.body, "No accounts have signed in yet.")).toBeTruthy();
  });

  it("offers the pager only when there is another page", async () => {
    mount({ users: [user()] });
    await settle();
    expect(queryByText(document.body, "Next")).toBeNull();
    expect(queryByText(document.body, "1 user")).toBeTruthy();

    mount({ users: [user()], hasNextPage: true });
    await settle();
    expect(queryByText(document.body, "Next")).toBeTruthy();
  });

  it("advances a page when asked", async () => {
    let advanced = 0;
    mount({ users: [user()], hasNextPage: true, onNext: () => advanced++ });
    await settle();

    const next = queryByText(document.body, "Next");
    (next as HTMLButtonElement).click();
    await settle();
    expect(advanced).toBe(1);
  });

  it("reports a failure instead of an empty register", async () => {
    mount({ users: [], error: "Failed to list users" });
    await settle();

    expect(queryByText(document.body, "Failed to list users")).toBeTruthy();
    expect(queryByText(document.body, "No accounts have signed in yet.")).toBeNull();
  });
});
