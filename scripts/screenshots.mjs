#!/usr/bin/env node
// Retakes the README screenshots in docs/img/ from the browser dev build (mock backend, no cluster).
//
//   node scripts/screenshots.mjs                 # all shots, dark mode, 2x
//   node scripts/screenshots.mjs why env         # only these
//   node scripts/screenshots.mjs --light --scale 1 --out /tmp/shots
//
// Uses a running `pnpm dev` on http://localhost:1420 if there is one, otherwise starts it and
// stops it again at the end. Needs Playwright with Chromium (`npm i -D playwright` and
// `npx playwright install chromium` if it is not installed globally).
//
// The mock's pod statuses churn over time, so a shot that needs a specific state (a crash-looping
// pod for `why`) waits for it. Each scene drives the app only through keys and visible text, the
// way a person would, so a changed default key shows up here as a failing scene.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

let chromium;
try {
  ({ chromium } = require("playwright"));
} catch {
  console.error("playwright not found: npm i -D playwright && npx playwright install chromium");
  process.exit(1);
}

// ---- arguments ----
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const out = path.resolve(flag("--out") ?? path.join(root, "docs/img"));
const scale = Number(flag("--scale") ?? 2);
const url = flag("--url") ?? "http://localhost:1420/";
const light = args.includes("--light");
const only = args.filter((a) => !a.startsWith("--"));

// the size the README images have always had (CSS pixels; the app applies its own 1.2x zoom)
const VIEWPORT = { width: 1576, height: 868 };

// ---- helpers ----
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function up(u) {
  try {
    return (await fetch(u)).ok;
  } catch {
    return false;
  }
}

async function ensureServer() {
  if (await up(url)) return null;
  const port = new URL(url).port || "1420";
  console.log(`starting pnpm dev on ${port} …`);
  const child = spawn("pnpm", ["dev", "--port", port, "--strictPort"], { cwd: root, stdio: "ignore", detached: true });
  for (let i = 0; i < 60; i++) {
    if (await up(url)) return child;
    await sleep(500);
  }
  process.kill(-child.pid);
  throw new Error(`pnpm dev did not answer on ${url}`);
}

/** Key helpers bound to one page. `Mod` is Ctrl: the browser build runs as on Windows. */
function driver(page) {
  const d = {
    page,
    wait: (ms = 500) => page.waitForTimeout(ms),
    key: async (k, ms = 300) => {
      await page.keyboard.press(k);
      await page.waitForTimeout(ms);
    },
    /** `:` command bar, e.g. cmd("pods shop"). */
    cmd: async (s) => {
      await d.key(":", 200);
      await page.keyboard.type(s);
      await d.wait(200);
      await d.key("Enter", 800);
    },
    /** leader (`Mod+.`) followed by one key. */
    leader: async (k) => {
      await d.key("Control+.", 150);
      await d.key(k, 600);
    },
    /** Moves the table cursor to the first row containing this text (clicks its name cell). */
    row: async (text) => {
      const row = page.locator('[role="row"]', { hasText: text }).first();
      const box = await row.boundingBox();
      if (!box) throw new Error(`no row with "${text}"`);
      await row.click({ position: { x: Math.min(60, box.width / 4), y: box.height / 2 } });
      await d.wait(300);
    },
    /** Polls until `text` is visible (mock data that churns); throws after `ms`. */
    until: async (text, ms = 30000) => {
      await page.getByText(text).first().waitFor({ state: "visible", timeout: ms });
    },
    /** Moves the mouse out of the way so no hover bar or tooltip lands in the shot. */
    park: () => page.mouse.move(VIEWPORT.width - 2, VIEWPORT.height - 2),
  };
  return d;
}

// ---- scenes: file name → steps; captions live in README.md ----
async function checkoutLogs(d) {
  await d.page.setViewportSize({ ...VIEWPORT, height: 1080 });
  await d.cmd("pods shop");
  await d.row("checkout");
  await d.key("l", 1300);
}

const scenes = {
  contrast: async (d) => {
    await checkoutLogs(d);
    await d.cmd("contrast /api/checkout");
    await d.page.locator(".li-table").first().waitFor({ timeout: 5000 });
  },
  trace: async (d) => {
    await checkoutLogs(d);
    await d.cmd("trace demo-failed demo-ok");
    await d.key("Enter", 1200);
    await d.page.locator(".li-trace tr[data-diff]", { hasText: "payment timeout" }).first().waitFor({ timeout: 8000 });
  },
  breakpoint: async (d) => {
    await d.cmd("deploy shop");
    await d.row("orders");
    await d.cmd("breakpoint status=500 path=/api/checkout");
    await d.until("Arm a log breakpoint", 5000);
    await d.key("End");
  },
  incident: async (d) => {
    await d.cmd("pods shop");
    await d.row("checkout");
    await d.cmd("breakpoint status=500 path=/api/checkout");
    await d.page.getByText("5 seconds", { exact: true }).click();
    await d.page.getByRole("button", { name: /Arm breakpoint/ }).click();
    await d.page.locator(".inc-panel").first().waitFor({ timeout: 45000 });
    await d.page.locator(".inc-time button", { hasText: "Capture time" }).click();
    await d.page.locator(".k-toast").first().waitFor({ state: "hidden", timeout: 12000 });
  },
  whatif: async (d) => {
    await d.cmd("svc shop");
    await d.row("web");
    await d.cmd("whatif");
    await d.page.locator(".impact .tl-row.row").first().waitFor({ timeout: 6000 });
    await d.key("j");
  },
  promote: async (d) => {
    await d.cmd("promote shop/orders test prod");
    await d.page.locator(".impact .tl-row.row", { hasText: "kafka-credentials" }).last().click({ timeout: 7000 });
  },
  duel: async (d) => {
    await d.cmd("duel");
    await d.page.locator(".duel button[data-tip-action='duel.save']").click({ timeout: 6000 });
    await d.page.getByText("Run suite", { exact: false }).first().waitFor({ timeout: 6000 });
    await d.page.locator(".duel button[data-tip-action='duel.run']").click({ timeout: 6000 });
    await d.page.locator(".duel [data-verdict='Different']").first().waitFor({ timeout: 5000 });
    for (const summary of await d.page.locator(".duel details summary").all()) await summary.click({ timeout: 3000 });
    await d.page.locator(".duel h2, .duel .t-label").first().click({ timeout: 1500 }).catch(() => {});
  },
  // Split panes: pods, deployments and services side by side; staging open as a second context tab
  panes: async (d) => {
    await d.cmd("ctx staging");
    await d.key("Control+Tab", 800); // back to default: staging stays open, warm
    await d.cmd("pods shop");
    await d.leader("r");
    await d.cmd("deploy shop");
    await d.leader("d");
    await d.cmd("svc payments");
    await d.wait(1500);
  },

  // :why on a crash-looping pod, opened beside the pod list
  why: async (d) => {
    await d.cmd("pods shop");
    await d.until("CrashLoopBackOff", 60000);
    await d.row("CrashLoopBackOff");
    await d.key("+", 200); // open the next view beside this one
    await d.key("Shift+W", 2500);
  },

  // Env view of a Deployment: secrets masked, addresses rewritten to local forwards, side effects
  env: async (d) => {
    await d.cmd("deploy shop");
    await d.row("orders");
    await d.key("+", 200);
    await d.key("Shift+E", 2500);
  },

  "agent-checkout": async (d) => {
    await d.cmd("deploy shop");
    await d.row("checkout");
    await d.cmd("mcp demo checkout");
    await d.until("agent 1", 15000);
    await d.page.locator(".k-toast").first().waitFor({ state: "hidden", timeout: 15000 });
    await d.page.getByText("agent 1", { exact: true }).first().click({ timeout: 5000 });
    await d.until("agent's exact match after masking", 5000);
    await d.wait(1000);
  },

  // An agent asks to start a dev set; the request waits for approval in kns
  "agent-approval": async (d) => {
    await d.cmd("deploy shop");
    await d.cmd("mcp demo");
    await d.until("agent 1", 30000);
    // let the demo agent's toasts time out so they do not cover the dialog
    await d.wait(8000);
    await d.leader("y");
    await d.wait(1500);
  },

  // :toolbox fedora: a pod of its own from a distro image, a zsh shell beside the pod list
  toolbox: async (d) => {
    await d.cmd("pods shop");
    await d.cmd("toolbox fedora");
    await d.until("Toolbox shell", 5000);
    await d.key("Enter", 300); // the dialog: shop, fedora:43, zsh and tools on
    await d.until("kns toolbox", 15000);
    for (const line of ["cat /etc/os-release | head -2", "dig +short api.shop.svc.cluster.local", "nc -zv postgres.shop 5432", "curl -s api.shop:8080/healthz"]) {
      await d.page.keyboard.type(line, { delay: 5 });
      await d.key("Enter", 250);
    }
    await d.wait(6000); // the "runs in shop" toast times out
  },

  // Database view: right-click a Postgres pod → open database; tables, rows and a JSON cell
  database: async (d) => {
    await d.cmd("pods payments");
    await d.row("postgres");
    await d.cmd("db");
    await d.until("orders", 15000);
    await d.page.locator(".db-table", { hasText: "orders" }).first().click();
    await d.wait(600);
    await d.page.locator(".db-grid td", { hasText: "gift" }).first().click();
    await d.wait(600);
    // the click scrolled the grid to the cell: show the first columns
    await d.page.locator(".db-grid-scroll").first().evaluate((e) => (e.scrollLeft = 0));
    await d.park();
    await d.wait(300);
  },

  // OpenSearch view: a search pod opened from the pod list; indices, a query and a document's JSON
  opensearch: async (d) => {
    await d.cmd("pods shop");
    await d.row("search");
    await d.cmd("search");
    await d.until("orders-2026.12", 15000);
    await d.page.locator(".os-index", { hasText: "orders-2026.12" }).first().click();
    await d.wait(400);
    await d.page.locator(".os-query input").first().fill("status:paid AND total:>500");
    await d.key("Enter", 800);
    await d.page.locator(".os-grid tbody tr").nth(1).click();
    await d.wait(600);
    await d.park();
    await d.wait(300);
  },

  // :routes: every HTTP and gRPC way in, host and path → Ingress or HTTPRoute → Service → pods
  routes: async (d) => {
    await d.cmd("pods shop");
    await d.cmd("routes");
    await d.until("api.example.com", 15000);
    // the cursor on the gRPC Refund method, whose Service has no ready pods
    await d.key("j", 150);
    await d.key("j", 150);
    await d.wait(600);
  },

  // :datastores all: every database and search cluster the apps use, with the users of the Aurora writer below
  datastores: async (d) => {
    await d.cmd("pods shop");
    await d.cmd("datastores all");
    await d.until("Search clusters", 15000);
    await d.wait(600);
  },

  // Tools hub: every tool with its keys, live status and "Try it"
  "tools-hub": async (d) => {
    await d.cmd("pods shop");
    await d.cmd("tools");
    await d.wait(1500);
  },
};

// ---- run ----
const names = only.length ? only : Object.keys(scenes);
const unknown = names.filter((n) => !scenes[n]);
if (unknown.length) {
  console.error(`unknown shot(s): ${unknown.join(", ")}; known: ${Object.keys(scenes).join(", ")}`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
const server = await ensureServer();
const browser = await chromium.launch();
let failed = 0;
try {
  for (const name of names) {
    // a fresh context per shot: empty localStorage, so the default workspace and settings
    const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: scale, colorScheme: light ? "light" : "dark" });
    const page = await context.newPage();
    page.on("pageerror", (e) => console.warn(`  [${name}] page error: ${e.message}`));
    try {
      await page.goto(url);
      await page.waitForTimeout(2000);
      const d = driver(page);
      await scenes[name](d);
      await d.park();
      await d.wait(400);
      const file = path.join(out, `${name}.png`);
      await page.screenshot({ path: file });
      console.log(`ok   ${path.relative(root, file)}`);
    } catch (e) {
      failed++;
      console.error(`FAIL ${name}: ${e.message.split("\n")[0]}`);
      await page.screenshot({ path: path.join(out, `${name}.failed.png`) }).catch(() => {});
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
  if (server) process.kill(-server.pid);
}
process.exit(failed ? 1 : 0);
