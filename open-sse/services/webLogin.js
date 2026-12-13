// Interactive web login capture for web-cookie providers.
//
// Opens a persistent HEADED Chrome window at the provider's login page using a
// per-provider profile under <DATA_DIR>/browser-profiles/web-login/. The user
// logs in by hand (and clears any Cloudflare challenge in that window); we
// poll the context until every required token from webLoginConfig is present,
// then serialize the whole cookie jar as a paste-equivalent credential.
//
// The profile persists, so a repeat login usually finds the session still
// alive and resolves in one poll — and a warm profile keeps cf_clearance.
//
// Container / headless hosts (Docker, Codespaces, bare VPS without a display)
// cannot run a headed local browser. In that mode set NINEROUTER_CDP_URL to a
// Chrome instance launched with `--remote-debugging-port=9222` and we drive it
// via the Chrome DevTools Protocol instead.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { join } from "node:path";
import { loadRuntimeDep } from "./lazyRuntime.js";
import { getWebLoginConfig } from "./webLoginConfig.js";
import { getWritableDataDir } from "../utils/writableDataDir.js";
import { pruneProfileCaches, formatBytes } from "./browserProfileCache.js";
import { resolveSystemChromeExecutable, isMissingDisplay } from "../executors/browserExecutableCheck.js";

const POLL_INTERVAL_MS = 1500;
const LOGIN_TIMEOUT_MS = 300000;

// Default Chrome remote-debugging endpoint. Set NINEROUTER_CDP_URL to override.
// The user must launch Chrome with `--remote-debugging-port=9222` (and, in a
// headless container, `--headless=new --no-sandbox --disable-gpu`).
const DEFAULT_CDP_URL = "ws://localhost:9222";

/** Container / headless / otherwise restricted host: no local headed Chrome can run here. */
export function isRestrictedEnvironment() {
  // Codespaces / GitHub Codespaces
  if (process.env.CODESPACES === "true" || process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN) {
    return "GitHub Codespaces";
  }

  // Docker
  if (existsSync("/.dockerenv")) return "Docker";
  try {
    const cgroup = readFileSync("/proc/1/cgroup", "utf8");
    if (cgroup.includes("docker")) return "Docker";
  } catch { /* ignore */ }

  // No display server → a headed browser cannot paint
  if (!process.env.DISPLAY && process.platform === "linux") return "headless";

  return null;
}

// Shared browser profiles: one Google login in a profile makes every
// "Continue with Google" provider login a single click.
function profileDir(profileName) {
  return path.join(getWritableDataDir(), "browser-profiles", sanitizeProfileName(profileName));
}

function matchesDomain(cookieDomain, cookie) {
  const want = String(cookieDomain || "").replace(/^\./, "").toLowerCase();
  const host = String(cookie.domain || "").replace(/^\./, "").toLowerCase();
  return !want || host === want || host.endsWith(`.${want}`);
}

/** Direct cookie value, or the joined `.0/.1/…` chunks (NextAuth/Supabase split large values). */
function findCookieValue(jar, source) {
  for (const name of [source.name, ...(source.names || [])]) {
    if (!name) continue;
    const direct = jar.get(name);
    if (direct) return direct;
    const chunks = new Map();
    for (const [cookieName, value] of jar) {
      if (!cookieName.startsWith(`${name}.`)) continue;
      const idx = Number(cookieName.split(".").pop());
      if (Number.isInteger(idx)) chunks.set(idx, value);
    }
    const joined = [];
    for (let i = 0; chunks.has(i); i++) joined.push(chunks.get(i));
    if (joined.length) return joined.join("");
  }
  return null;
}

/**
 * Read the required tokens from a live browser context.
 * Returns { ready, cookieHeader, localStorageValues }.
 * Exported so the login flow can be exercised without a real browser.
 */
export async function harvest(context, config) {
  const cookies = (await context.cookies()).filter((cookie) => matchesDomain(config.cookieDomain, cookie));
  const jar = new Map(cookies.map((cookie) => [cookie.name, cookie.value]));
  const localStorageValues = {};
  for (const page of context.pages()) {
    if (localStorageValues[config.tokenSources[0]?.name]) break;
    try {
      const url = page.url();
      if (!/^https?:/.test(url)) continue;
      const found = await page.evaluate((names) => {
        const out = {};
        for (const name of names) {
          const value = window.localStorage?.getItem(name);
          if (value) out[name] = value;
        }
        return out;
      }, config.tokenSources.filter((source) => source.type === "localStorage").map((source) => source.name));
      Object.assign(localStorageValues, found);
    } catch {
      // Page may be mid-navigation; try the next page.
    }
  }
  const ready = config.tokenSources.every((source) => {
    const value = source.type === "cookie"
      ? findCookieValue(jar, source)
      : (localStorageValues[source.name] || null);
    // Optional sources enrich the credential without gating completion.
    if (source.optional) return true;
    if (!value) return false;
    if (source.validateCookie) return source.validateCookie(value);
    if (source.validateToken) return source.validateToken(value);
    if (config.validateToken) return config.validateToken(value);
    if (config.validateCookie) return config.validateCookie(value);
    return true;
  });
  const cookieHeader = cookies
    .filter((cookie) => cookie.value)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
  return { ready, cookieHeader, localStorageValues };
}

// providerId -> { status, startedAt, credential?, error? }
const sessions = new Map();

// One Chromium lock per profile dir: a second launch on the same persistent
// profile fails, so refuse up front with an actionable message.
const busyProfiles = new Map(); // profileName -> providerId

export function getWebLoginStatus(providerId) {
  return sessions.get(providerId) || null;
}

/** Existing browser profiles the user can pick from (shared across providers). */
export function listWebLoginProfiles() {
  const root = path.join(getWritableDataDir(), "browser-profiles");
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "web-login")
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

export function cancelWebLogin(providerId) {
  const session = sessions.get(providerId);
  if (!session || session.status !== "running") return false;
  session.cancelled = true;
  return true;
}

/** "default" unless the user picked/created a named profile. */
function sanitizeProfileName(name) {
  const cleaned = String(name || "").trim().replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 40);
  return cleaned || "default";
}

export async function startWebLogin(providerId, profileName = "default") {
  const config = getWebLoginConfig(providerId);
  if (!config) throw new Error(`No web-login config for provider "${providerId}"`);
  const existing = sessions.get(providerId);
  if (existing?.status === "running") return existing;
  const profile = sanitizeProfileName(profileName);
  if (busyProfiles.has(profile)) {
    throw new Error(`Profile "${profile}" is already open for ${busyProfiles.get(profile)} — finish that login first or pick another profile`);
  }

  const session = { providerId, profile, status: "running", startedAt: Date.now(), cancelled: false };
  sessions.set(providerId, session);
  busyProfiles.set(profile, providerId);
  // Fire-and-forget: callers poll getWebLoginStatus().
  runLogin(session, config)
    .catch((error) => {
      session.status = "error";
      session.error = error?.message || String(error);
    })
    .finally(() => busyProfiles.delete(profile));
  return session;
}

// Chromium leaves Singleton* lock files when a launch is killed; a stale lock
// makes every next launch fail with "ProcessSingleton". Remove and retry once.
function clearStaleSingletonLocks(dir) {
  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    try { rmSync(join(dir, name), { force: true }); } catch { /* best-effort */ }
  }
}

async function launchLoginBrowser(chromium, dir, executablePath) {
  try {
    return await chromium.launchPersistentContext(dir, {
      headless: false,
      executablePath,
      viewport: null,
      args: ["--disable-blink-features=AutomationControlled"],
    });
  } catch (error) {
    if (!/ProcessSingleton|SingletonLock/i.test(String(error?.message || ""))) throw error;
    clearStaleSingletonLocks(dir);
    return await chromium.launchPersistentContext(dir, {
      headless: false,
      executablePath,
      viewport: null,
      args: ["--disable-blink-features=AutomationControlled"],
    });
  }
}

async function runLogin(session, config) {
  const { chromium } = await loadRuntimeDep("playwright-core");
  const restricted = isRestrictedEnvironment();
  const cdpUrl = process.env.NINEROUTER_CDP_URL || DEFAULT_CDP_URL;
  const executablePath = resolveSystemChromeExecutable();

  const dir = profileDir(session.profile);
  let persistent = false; // true when we own a persistent profile dir to clean up

  // `browser` (CDP Browser object, set only in CDP branches) vs `context` (the
  // BrowserContext we navigate + harvest cookies from). Both branches must end
  // with `context` being a BrowserContext.
  let browser;
  let context;

  // Container / headless hosts cannot run a headed local browser. In that mode
  // we drive an already-running Chrome via the Chrome DevTools Protocol instead.
  // The user must launch Chrome with `--remote-debugging-port=9222` (and, in a
  // headless container, `--headless=new --no-sandbox --disable-gpu`).
  if (restricted) {
    browser = await chromium.connectOverCDP(cdpUrl).catch((error) => {
      throw new Error(
        `Web login runs in a ${restricted} environment and needs a remote Chrome via the Chrome DevTools Protocol. ` +
        `Set NINEROUTER_CDP_URL to a running Chrome instance (default ${DEFAULT_CDP_URL}) and launch Chrome with --remote-debugging-port=9222. Underlying error: ${error?.message || error}`,
      );
    });
    const contexts = browser.contexts() || [];
    context = contexts[0] || (await browser.newBrowserContext());
  } else if (executablePath) {
    try {
      context = await launchLoginBrowser(chromium, dir, executablePath);
      persistent = true;
    } catch (error) {
      if (isMissingDisplay(error?.message)) {
        // Host has Chrome but no display (e.g. bare VPS). Fall back to CDP if
        // configured, otherwise surface a clear message.
        if (cdpUrl) {
          browser = await chromium.connectOverCDP(cdpUrl).catch((cdpError) => {
            throw new Error(
              `Chrome exists at ${executablePath} but this host has no display server to run a headed browser. ` +
              `Set NINEROUTER_CDP_URL to a remote Chrome instance (default ${DEFAULT_CDP_URL}) launched with --remote-debugging-port=9222. Underlying CDP error: ${cdpError?.message || cdpError}`,
            );
          });
          const contexts = browser.contexts() || [];
          context = contexts[0] || (await browser.newBrowserContext());
        } else {
          throw new Error(
            `Chrome exists at ${executablePath} but this host has no display server to run a headed browser. ` +
            `Run Chrome with --remote-debugging-port=9222 and set NINEROUTER_CDP_URL, or set CHROME_PATH/NINEROUTER_BROWSER_BIN to a Chrome ` +
            "that can run headed.",
          );
        }
      } else {
        throw error;
      }
    }
  } else {
    throw new Error(
      "No Chrome/Chromium executable found — set CHROME_PATH or NINEROUTER_BROWSER_BIN, or install Google Chrome. " +
      "In a container/headless environment, set NINEROUTER_CDP_URL to a running Chrome instance (launch with --remote-debugging-port=9222).",
    );
  }

  const page = context.pages()[0] || (await context.newPage());

  try {
    await page.goto(config.loginUrl, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});

    const deadline = Date.now() + LOGIN_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (session.cancelled) {
        session.status = "cancelled";
        return;
      }
      await page.waitForTimeout(POLL_INTERVAL_MS);
      const found = await harvest(context, config);
      if (!found.ready) continue;

      if (config.credentialFrom === "localStorageValue") {
        const source = config.tokenSources[0];
        let val = found.localStorageValues[source.name];
        try {
          const parsed = JSON.parse(val);
          if (parsed && typeof parsed.value === "string") val = parsed.value;
        } catch {
          // not JSON, keep raw
        }
        session.credential = val;
      } else {
        session.credential = found.cookieHeader;
      }
      session.status = "success";
      return;
    }
    session.status = "timeout";
    session.error = "Login window timed out after 5 minutes — try again";
  } finally {
    if (persistent) {
      await context.close().catch(() => {});
      clearStaleSingletonLocks(dir);
      // Chrome's caches balloon far past the session data we keep; drop them
      // while the profile is closed and rebuilding is free.
      const pruned = pruneProfileCaches(dir);
      if (pruned.freedBytes > 0) {
        console.log("[webLogin] pruned", formatBytes(pruned.freedBytes), "from profile", session.profile);
      }
    } else {
      // CDP context: just close the page/context we created, leave the remote browser running.
      try { await context.close(); } catch { /* ignore */ }
    }
  }
}
