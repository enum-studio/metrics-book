import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { peopleQuery } from "../../admin/data";
import { meQuery } from "../../shell/theme";
import { MetricOwnership, ownersQuery } from "./ownership";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { ApiError } from "../../api/client";
import { OwnerLine, FollowButton, type Owners } from "./ownership";

const owners: Owners = {
  owner_team: "commercial",
  owner: { email: "owner@example.com", name: "Alex", title: "Sales lead" },
  follower_count: 3,
  following: false,
  can_assign: false,
};
const container = document.createElement("div");
const root = createRoot(container);
afterEach(() => {
  act(() => {
    root.render(null);
  });
});
it("names the team, owner, title and followers", () => {
  act(() => {
    root.render(<OwnerLine owners={owners} />);
  });
  expect(container.textContent).toBe(
    "Commercial · Alex, Sales lead · 3 followers",
  );
});
it("shows only the team when no person owns the metric", () => {
  act(() => {
    root.render(<OwnerLine owners={{ ...owners, owner: null }} />);
  });
  expect(container.textContent).toBe("Commercial");
});
it("follows and unfollows through the offered action", () => {
  function Toggle() {
    const [following, setFollowing] = useState(false);
    return (
      <FollowButton
        following={following}
        pending={false}
        onChange={() => {
          setFollowing(!following);
        }}
        error={null}
      />
    );
  }
  act(() => {
    root.render(<Toggle />);
  });
  const button = container.querySelector("button");
  expect(button?.textContent).toBe("Follow");
  act(() => button?.click());
  expect(button?.textContent).toBe("Following");
  expect(button?.getAttribute("aria-pressed")).toBe("true");
  act(() => button?.click());
  expect(button?.textContent).toBe("Follow");
});
it("keeps the previous follow state and explains a refusal", () => {
  act(() => {
    root.render(
      <FollowButton
        following={false}
        pending={false}
        onChange={() => {
          throw new Error("No action requested");
        }}
        error={
          new ApiError(
            403,
            "forbidden",
            "Cannot follow",
            undefined,
            undefined,
            {
              field: null,
              value: null,
              rule: null,
              suggestion: "Sign in again.",
            },
          )
        }
      />,
    );
  });
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "forbidden",
  );
  expect(container.textContent).toContain("Sign in again.");
  expect(container.querySelector("button")?.textContent).toBe("Follow");
});

it.each([false, true])(
  "shows the owner picker only when the API allows assignment (%s)",
  (can_assign) => {
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    client.setQueryData(meQuery.queryKey, {
      kind: "person",
      id: "reader",
      email: "reader@example.com",
      name: "Reader",
      theme: "system",
      may_admin: true,
      access_version: "v1",
    });
    client.setQueryData(ownersQuery("shop.sales").queryKey, {
      ...owners,
      can_assign,
    });
    client.setQueryData(peopleQuery.queryKey, {
      people: [
        {
          email: "owner@example.com",
          title: "Sales lead",
          id: "owner",
          verified: true,
          suspended: false,
          impersonate: "allowed",
          access_now: "allow",
          roles: ["viewer"],
          rules: [],
          rule_matches: [],
          last_sign_in: null,
          decision: null,
        },
      ],
      complete: true,
    });
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <MetricOwnership name="shop.sales" />
        </QueryClientProvider>,
      );
    });
    const picker = container.querySelector("select");
    expect(picker !== null).toBe(can_assign);
    if (picker) {
      expect([...picker.options].map((option) => option.text)).toEqual([
        "No owner",
        "owner@example.com, Sales lead",
      ]);
      expect(picker.value).toBe("owner@example.com");
      act(() => {
        picker.value = "";
        picker.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const save = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Save business owner",
      );
      act(() => save?.click());
      expect(container.textContent).toContain(
        "Remove the business owner from this metric?",
      );
      expect(
        [...container.querySelectorAll("button")].some(
          (button) => button.textContent === "Confirm business owner",
        ),
      ).toBe(true);
      expect(client.isMutating()).toBe(0);
    }
    client.clear();
  },
);

it("lets a team lead enter an owner's email without fetching People", () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(meQuery.queryKey, {
    kind: "person",
    id: "lead",
    name: "Lead",
    email: "lead@example.com",
    theme: "system",
    may_admin: false,
    access_version: "v1",
  });
  client.setQueryData(ownersQuery("shop.sales").queryKey, {
    ...owners,
    can_assign: true,
  });
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <MetricOwnership name="shop.sales" />
      </QueryClientProvider>,
    );
  });
  expect(
    container.querySelector<HTMLInputElement>('input[type="email"]')?.value,
  ).toBe("owner@example.com");
  expect(client.getQueryState(peopleQuery.queryKey)?.fetchStatus).toBe("idle");
  client.clear();
});

it.each([
  ["no team", null, "3 followers"],
  ["a team", "commercial", "Commercial · 3 followers"],
])(
  "starts the unassigned line without a separator when the reader may assign, with %s",
  (_case, owner_team, line) => {
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    client.setQueryData(meQuery.queryKey, {
      kind: "person",
      id: "reader",
      email: "reader@example.com",
      name: "Reader",
      theme: "system",
      may_admin: true,
      access_version: "v1",
    });
    client.setQueryData(ownersQuery("shop.sales").queryKey, {
      ...owners,
      owner: null,
      owner_team,
      can_assign: true,
    });
    client.setQueryData(peopleQuery.queryKey, { people: [], complete: true });
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <MetricOwnership name="shop.sales" />
        </QueryClientProvider>,
      );
    });
    const text = container.textContent;
    expect(text).toContain(line);
    expect(text).not.toContain("Business owner");
    // "Assign an owner" below carries it; "Unassigned" is for readers who cannot act.
    expect(text).not.toContain("Unassigned");
    expect(text).toContain("Assign an owner");
    if (owner_team === null) expect(text).not.toContain("· 3 followers");
  },
);

it("leaves the follower count out at zero", () => {
  act(() => {
    root.render(<OwnerLine owners={{ ...owners, follower_count: 0 }} />);
  });
  expect(container.textContent).toBe("Commercial · Alex, Sales lead");
});

it("shows no follower count in the header at zero", () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(meQuery.queryKey, {
    kind: "person",
    id: "reader",
    email: "reader@example.com",
    name: "Reader",
    theme: "system",
    may_admin: false,
    access_version: "v1",
  });
  client.setQueryData(ownersQuery("shop.sales").queryKey, {
    ...owners,
    owner: null,
    owner_team: "customer",
    follower_count: 0,
    can_assign: false,
  });
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <MetricOwnership name="shop.sales" />
      </QueryClientProvider>,
    );
  });
  expect(container.textContent).toContain("Business owner · Unassigned");
  expect(container.textContent).toContain("Customer");
  expect(container.textContent).not.toContain("follower");
});
