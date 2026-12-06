// Playwright from web/, for site-shots.mjs and readme-clips.mjs, and site-shots.mjs's loopback check and sign-in to a
// seeded local instance.
import { createRequire } from "node:module";

// Playwright lives in web/node_modules, which a script outside web/ does not see by itself.
export const { chromium } = createRequire(new URL("../../../web/package.json", import.meta.url))("@playwright/test");

// The seed's throwaway local credentials (web/scripts/seed.mjs), not a secret.
export const SEED_USER = "dev";
export const SEED_PASSWORD = "dev-password-only-for-local-testing";

/** The instance's origin, or exits when it is not a loopback address: the scripts sign in with the seed's credentials. */
export function loopbackOrigin(url) {
  const origin = new URL(url);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname)) {
    console.error(`refusing ${origin.host}: this signs in with the seed's credentials, so only a loopback instance is allowed`);
    process.exit(2);
  }
  return origin.origin;
}

/**
 * Signs in once and returns the cookies to reuse (`storageState`) and `findFeed(title)`, which finds a seeded feed by
 * part of its title. When nothing answers at `origin` it throws an error of one plain line with `exitCode` 2, for the
 * caller to print once it has cleaned up.
 */
export async function signIn(browser, origin, user = SEED_USER, password = SEED_PASSWORD) {
  const login = await browser.newContext();
  try {
    const lp = await login.newPage();
    await lp.goto(origin + "/").catch(() => {
      throw Object.assign(new Error(`no Kipple at ${origin}: start it with KIPPLE_SEED_SET=site npm run seed from web/, or pass --url`), { exitCode: 2 });
    });
    await lp.getByLabel("Username").fill(user);
    await lp.getByLabel("Password", { exact: true }).fill(password);
    await lp.getByRole("button", { name: "Sign in" }).click();
    await lp.getByRole("navigation", { name: "Primary" }).first().waitFor({ timeout: 15000 });
    const boot = await (await lp.request.get(origin + "/api/bootstrap")).json();
    const findFeed = (title) => {
      const found = boot.feeds.find((f) => f.title.includes(title));
      if (!found) throw new Error(`no feed titled like "${title}" (seed with KIPPLE_SEED_SET=site and wait for the first fetch)`);
      return found;
    };
    return { storageState: await login.storageState(), findFeed };
  } finally {
    await login.close();
  }
}
