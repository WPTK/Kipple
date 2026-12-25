import { describe, expect, it } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { axe } from "vitest-axe";
import { makeQueryClient } from "@/App";
import type { SettingMeta } from "@/api/admin";
import { bootstrap, json, mockFetch } from "@/test/mockApi";
import { ConnectionSection, parseList } from "./ConnectionSection";
import { accountError } from "./AccountSection";
import { ApiError } from "@/api/client";

// Settings, Account & Devices, "Address and access": the public URL, the allowed host names, the trusted proxies and
// Cloudflare Access, each saved on its own through PATCH /api/settings.

const meta = (key: string, label: string, kind: SettingMeta["kind"], value: unknown, def: unknown): SettingMeta => ({
  key,
  label,
  kind,
  value,
  default: def,
  description: `About ${label}`,
  group: "connection",
  surface: "settings",
});

function world(values: Record<string, unknown> = {}) {
  const v: Record<string, unknown> = {
    "server.public_url": "",
    "security.allowed_hosts": [],
    "security.trusted_proxies": [],
    "security.cloudflare_access": {},
    ...values,
  };
  const body = () => ({
    settings: [
      meta("server.public_url", "Public address", "text", v["server.public_url"], ""),
      meta("security.allowed_hosts", "Other names for this server", "json", v["security.allowed_hosts"], []),
      meta("security.trusted_proxies", "Proxy addresses", "json", v["security.trusted_proxies"], []),
      meta("security.cloudflare_access", "Cloudflare Access", "json", v["security.cloudflare_access"], {}),
    ],
    values: v,
  });
  return { v, body };
}

function show(w: ReturnType<typeof world>, patch?: (body: Record<string, unknown>) => Response | Promise<Response>, withPassword = false) {
  const api = mockFetch({
    ...(withPassword ? { "GET /api/bootstrap": () => json(bootstrap) } : {}),
    "GET /api/settings": () => json(w.body()),
    "GET /api/auth/me": () => json({ username: "reader" }),
    "PATCH /api/settings": (_u, init) => {
      const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const custom = patch?.(b);
      if (custom) return custom;
      const { current: _c, ...rest } = b;
      void _c;
      Object.assign(w.v, rest);
      return json(w.body());
    },
  });
  const r = render(
    <QueryClientProvider client={makeQueryClient({ retry: false })}>
      <ConnectionSection />
    </QueryClientProvider>,
  );
  return { ...api, ...r };
}

const patches = (calls: { method: string; init?: RequestInit }[]) =>
  calls.filter((c) => c.method === "PATCH").map((c) => JSON.parse(String(c.init?.body)) as Record<string, unknown>);

describe("parseList", () => {
  it("takes one entry per line, commas or spaces, and drops blanks", () => {
    expect(parseList(" nas.local\n\nrss.example.com,  *.example.org \n")).toEqual(["nas.local", "rss.example.com", "*.example.org"]);
    expect(parseList("   ")).toEqual([]);
  });
});

/** The proxy fields sit behind a disclosure that starts closed unless one of them already holds something. */
async function openProxyFold(user: ReturnType<typeof userEvent.setup>) {
  const t = await screen.findByRole("button", { name: "For servers behind a proxy" });
  if (t.getAttribute("aria-expanded") === "false") await user.click(t);
}

describe("Address and access", () => {
  it("shows the saved values, says changes apply at once, and passes axe", async () => {
    const w = world({ "server.public_url": "https://rss.example.com", "security.allowed_hosts": ["nas.local", "*.example.org"], "security.cloudflare_access": { team_domain: "myteam.cloudflareaccess.com", aud: "abc" } });
    const { container } = show(w);
    expect(await screen.findByLabelText("Public address")).toHaveValue("https://rss.example.com");
    expect(screen.getByLabelText("Other names for this server")).toHaveValue("nas.local\n*.example.org");
    expect(screen.getByLabelText("Proxy addresses")).toHaveValue("");
    expect(screen.getByLabelText("Team domain")).toHaveValue("myteam.cloudflareaccess.com");
    expect(screen.getByText(/On: Kipple checks the Access token of/)).toBeInTheDocument();
    expect(screen.getByText(/Changes apply at once/)).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("says a list takes one entry per line ahead of the More link, not after it", async () => {
    const w = world();
    const body = w.body();
    body.settings[1]!.description = "Extra names you open Kipple by. The public address needs no entry.";
    mockFetch({ "GET /api/settings": () => json(body), "GET /api/auth/me": () => json({ username: "reader" }) });
    render(
      <QueryClientProvider client={makeQueryClient({ retry: false })}>
        <ConnectionSection />
      </QueryClientProvider>,
    );
    const more = await screen.findByRole("button", { name: "More about Other names for this server" });
    expect(more.parentElement).toHaveTextContent(/^Extra names you open Kipple by\. One per line\. More$/);
    await userEvent.click(more);
    expect(more.parentElement).toHaveTextContent(/^Extra names you open Kipple by\. One per line\. The public address needs no entry\. Less$/);
  });

  it("gives the focus of a button that has nothing left to do to the setting around it", async () => {
    show(world());
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Public address"), "x");
    await user.click(screen.getByRole("button", { name: "Revert Public address" }));
    expect(screen.queryByRole("button", { name: "Revert Public address" })).toBeNull();
    expect(document.activeElement).toHaveAttribute("data-setting-anchor");
  });

  it("saves each one on its own: the address trimmed, lists as lists, Access as one value", async () => {
    const { calls } = show(world());
    const user = userEvent.setup();
    const url = await screen.findByLabelText("Public address");
    // Nothing changed: nothing to save.
    expect(screen.getByRole("button", { name: "Save Public address" })).toBeDisabled();
    await user.type(url, " https://rss.example.com ");
    await user.keyboard("{Enter}");
    await screen.findByRole("button", { name: "Remove the public address" });

    await openProxyFold(user);
    const hosts = screen.getByLabelText("Other names for this server");
    await user.type(hosts, "nas.local{Enter}rss.example.com");
    await user.click(screen.getByRole("button", { name: "Save Other names for this server" }));

    const proxies = screen.getByLabelText("Proxy addresses");
    await user.type(proxies, "192.0.2.10, 198.51.100.0/24");
    await user.click(screen.getByRole("button", { name: "Save Proxy addresses" }));

    const access = screen.getByRole("group", { name: "Cloudflare Access" });
    await user.type(within(access).getByLabelText("Team domain"), "myteam.cloudflareaccess.com");
    await user.type(within(access).getByLabelText("Application audience (AUD) tag"), " abc ");
    await user.click(within(access).getByRole("button", { name: "Save Cloudflare Access" }));
    await within(access).findByRole("button", { name: "Turn off Cloudflare Access" });
    await user.click(within(access).getByRole("button", { name: "Turn off Cloudflare Access" }));
    await within(access).findByText(/^Off/);

    expect(patches(calls)).toEqual([
      { "server.public_url": "https://rss.example.com" },
      { "security.allowed_hosts": ["nas.local", "rss.example.com"] },
      { "security.trusted_proxies": ["192.0.2.10", "198.51.100.0/24"] },
      { "security.cloudflare_access": { team_domain: "myteam.cloudflareaccess.com", aud: "abc" } },
      { "security.cloudflare_access": {} },
    ]);
  });

  it("names the Save button for what it does while the write is on its way: Saving <label>", async () => {
    let release: (r: Response) => void = () => {};
    const held = new Promise<Response>((resolve) => (release = resolve));
    const w = world();
    show(w, () => held);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Public address"), "https://rss.example.com");
    await user.click(screen.getByRole("button", { name: "Save Public address" }));
    // Busy: the name says so, and the button is off.
    const busy = await screen.findByRole("button", { name: "Saving Public address" });
    expect(busy).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByRole("button", { name: "Save Public address" })).toBeNull();
    release(json(w.body()));
    await screen.findByRole("button", { name: "Remove the public address" });
  });

  it("shows the server's reason next to the field, and the Access-in-use refusal", async () => {
    const w = world({ "security.cloudflare_access": { team_domain: "myteam.cloudflareaccess.com", aud: "abc" } });
    show(w, (b) => {
      if ("security.trusted_proxies" in b)
        return json({ error: "invalid_settings", message: "invalid settings", keys: ["security.trusted_proxies"], issues: [{ key: "security.trusted_proxies", message: 'invalid address range "0.0.0.0/0": it covers every address' }] }, 400);
      if ("security.cloudflare_access" in b) return json({ error: "access_in_use", message: "this account has no web password and signs in through Cloudflare Access: set a web password first" }, 409);
      return undefined as unknown as Response;
    });
    const user = userEvent.setup();
    const proxies = await screen.findByLabelText("Proxy addresses");
    await user.type(proxies, "0.0.0.0/0");
    await user.click(screen.getByRole("button", { name: "Save Proxy addresses" }));
    expect(await screen.findByText(/it covers every address/)).toBeInTheDocument();
    expect(proxies).toHaveAttribute("aria-invalid", "true");
    expect(proxies).toHaveValue("0.0.0.0/0");

    const access = screen.getByRole("group", { name: "Cloudflare Access" });
    await user.click(within(access).getByRole("button", { name: "Turn off Cloudflare Access" }));
    expect(await within(access).findByText(/Set a web password first/)).toBeInTheDocument();
    expect(within(access).getByText(/On: Kipple checks/)).toBeInTheDocument();
  });
});

describe("Address and access: the web password", () => {
  it("is asked for before the trusted proxies or Access change, and sent with the write only", async () => {
    const { calls } = show(world(), undefined, true);
    const user = userEvent.setup();
    // The public URL needs no password.
    await user.type(await screen.findByLabelText("Public address"), "https://rss.example.com{Enter}");
    await screen.findByRole("button", { name: "Remove the public address" });

    await openProxyFold(user);
    const proxies = screen.getByLabelText("Proxy addresses");
    await user.type(proxies, "192.0.2.10");
    const save = screen.getByRole("button", { name: "Save Proxy addresses" });
    expect(save).toBeDisabled();
    await user.type(await screen.findByLabelText("Your web password, to save proxy addresses"), "correct-horse");
    await user.click(save);
    await screen.findByText(/^Off/);

    const access = screen.getByRole("group", { name: "Cloudflare Access" });
    await user.type(within(access).getByLabelText("Team domain"), "myteam.cloudflareaccess.com");
    await user.type(within(access).getByLabelText("Application audience (AUD) tag"), "abc");
    expect(within(access).getByRole("button", { name: "Save Cloudflare Access" })).toBeDisabled();
    await user.type(within(access).getByLabelText("Your web password, to save Cloudflare Access"), "correct-horse");
    await user.click(within(access).getByRole("button", { name: "Save Cloudflare Access" }));
    await within(access).findByText(/On: Kipple checks/);

    expect(patches(calls)).toEqual([
      { "server.public_url": "https://rss.example.com" },
      { "security.trusted_proxies": ["192.0.2.10"], current: "correct-horse" },
      { "security.cloudflare_access": { team_domain: "myteam.cloudflareaccess.com", aud: "abc" }, current: "correct-horse" },
    ]);
  });

  it("keeps the password field and its focus until the answer, then hands the focus to the setting", async () => {
    const w = world();
    // The answer waits: the saved value is shown at once, before the server has taken it.
    let answer: (ok: boolean) => void = () => {};
    show(
      w,
      ({ current: _c, ...rest }) => {
        void _c;
        return new Promise<Response>((resolve) => {
          answer = (ok) => {
            if (ok) Object.assign(w.v, rest);
            resolve(ok ? json(w.body()) : json({ error: "bad_password" }, 403));
          };
        });
      },
      true,
    );
    const user = userEvent.setup();
    await openProxyFold(user);
    const proxies = await screen.findByLabelText("Proxy addresses");
    await user.type(proxies, "192.0.2.10");
    const pw = await screen.findByLabelText("Your web password, to save proxy addresses");
    await user.type(pw, "wrong{Enter}");
    await screen.findByRole("button", { name: "Saving Proxy addresses" });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Revert Proxy addresses" })).toBeNull());
    expect(pw).toBeInTheDocument();
    act(() => answer(false));
    await screen.findByText("That web password isn't right.");
    expect(pw).toHaveFocus();
    await user.clear(pw);
    await user.type(pw, "correct-horse{Enter}");
    await screen.findByRole("button", { name: "Saving Proxy addresses" });
    act(() => answer(true));
    await waitFor(() => expect(pw).not.toBeInTheDocument());
    expect(proxies).toHaveFocus();

    // Access asks for the password as long as it is on, for Turn off too: the field goes when it is emptied.
    const access = screen.getByRole("group", { name: "Cloudflare Access" });
    const team = within(access).getByLabelText("Team domain");
    const aud = within(access).getByLabelText("Application audience (AUD) tag");
    await user.type(team, "myteam.cloudflareaccess.com");
    await user.type(aud, "abc");
    const accessPw = within(access).getByLabelText("Your web password, to save Cloudflare Access");
    await user.type(accessPw, "correct-horse{Enter}");
    await within(access).findByText(/On: Kipple checks/);
    act(() => answer(true));
    await within(access).findByRole("button", { name: "Save Cloudflare Access" });
    expect(accessPw).toHaveFocus();
    await user.clear(team);
    await user.clear(aud);
    await user.type(accessPw, "correct-horse{Enter}");
    await within(access).findByText(/^Off/);
    act(() => answer(true));
    await waitFor(() => expect(accessPw).not.toBeInTheDocument());
    expect(team).toHaveFocus();
  });

  it("says a wrong password and the open-mode lock-out plainly, and links the Access error to its fields", async () => {
    show(
      world(),
      (b) => {
        if ("security.trusted_proxies" in b) return json({ error: "proxy_is_you", message: "x" }, 409);
        if ("security.cloudflare_access" in b) return json({ error: "bad_password" }, 403);
        return undefined as unknown as Response;
      },
      true,
    );
    const user = userEvent.setup();
    await openProxyFold(user);
    const proxies = await screen.findByLabelText("Proxy addresses");
    await user.type(proxies, "127.0.0.1");
    await user.type(await screen.findByLabelText("Your web password, to save proxy addresses"), "pw{Enter}");
    expect(await screen.findByText(/Your own address is in this list/)).toBeInTheDocument();

    const access = screen.getByRole("group", { name: "Cloudflare Access" });
    await user.type(within(access).getByLabelText("Team domain"), "myteam.cloudflareaccess.com");
    await user.type(within(access).getByLabelText("Application audience (AUD) tag"), "abc");
    await user.type(within(access).getByLabelText("Your web password, to save Cloudflare Access"), "wrong{Enter}");
    const note = await within(access).findByText("That web password isn't right.");
    const holder = note.closest("[id]") as HTMLElement;
    const team = within(access).getByLabelText("Team domain");
    expect(team.getAttribute("aria-describedby")?.split(" ")).toContain(holder.id);
    expect(team).toHaveAttribute("aria-invalid", "true");
    expect(within(access).getByLabelText("Application audience (AUD) tag").getAttribute("aria-describedby")?.split(" ")).toContain(holder.id);
  });
});

describe("accountError", () => {
  it("says what access_changed means", () => {
    const e = new ApiError(409, "access_changed", { error: "access_changed", message: "x" });
    expect(accountError(e)).toMatch(/Cloudflare Access settings changed while this was being checked/);
  });
});