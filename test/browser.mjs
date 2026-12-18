// A real browser checkout through the web SDK, against a shop that uses the sandbox:
//   node test/browser.mjs <shop URL> <screenshot dir>
// Drives headless Chrome over the DevTools protocol (Chrome must be installed). No dependencies.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SHOP = (process.argv[2] || "http://localhost:5512").replace(/\/$/, "");
const SHOTS = process.argv[3] || path.join(tmpdir(), "sandbox-shots");
const CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const CODE = process.env.CODE || "123456";
mkdirSync(SHOTS, { recursive: true });

const profile = mkdtempSync(path.join(tmpdir(), "sandbox-chrome-"));
const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=9333", `--user-data-dir=${profile}`, "--window-size=1280,1600", "--no-first-run", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ws;
let nextId = 1;
const pending = new Map();
const logs = [];
async function connect() {
  for (let i = 0; i < 40; i++) {
    try {
      const targets = await (await fetch("http://127.0.0.1:9333/json")).json();
      const page = targets.find((t) => t.type === "page");
      if (page) {
        ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
        ws.onmessage = (m) => {
          const msg = JSON.parse(m.data);
          if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
          if (msg.method === "Runtime.consoleAPICalled") logs.push(`[${msg.params.type}] ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
          if (msg.method === "Runtime.exceptionThrown") logs.push(`[exception] ${msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text}`);
          // Frames from other origins (the SDK's iframe) are separate targets: watch them too.
          if (msg.method === "Target.attachedToTarget") {
            const sid = msg.params.sessionId;
            cdp("Runtime.enable", {}, sid);
            cdp("Network.enable", {}, sid);
            cdp("Runtime.runIfWaitingForDebugger", {}, sid);
            cdp("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sid);
          }
          if (msg.method === "Network.loadingFailed") logs.push(`[error] request failed: ${msg.params.errorText} ${msg.params.blockedReason || msg.params.corsErrorStatus?.corsError || ""}`);
          if (msg.method === "Network.responseReceived" && msg.params.response.status >= 400) logs.push(`[error] ${msg.params.response.status} ${msg.params.response.url}`);
          if (msg.method === "Network.requestWillBeSent" && process.env.TRACE) logs.push(`[req] ${msg.params.request.method} ${msg.params.request.url.slice(0, 120)}`);
        };
        return;
      }
    } catch { /* not up yet */ }
    await sleep(250);
  }
  throw new Error("Chrome didn't start");
}
const cdp = (method, params = {}, sessionId) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
});
const evaluate = async (expression) => {
  const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  return r.result?.result?.value;
};
async function waitFor(expression, what, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await evaluate(expression).catch(() => false)) return;
    await sleep(300);
  }
  await shot(`timeout-${what.replace(/\W+/g, "-")}`);
  throw new Error(`Timed out waiting for ${what}. URL: ${await evaluate("location.href")}\n${logs.slice(-15).join("\n")}`);
}
let n = 0;
async function shot(name) {
  const r = await cdp("Page.captureScreenshot", { format: "png" });
  const file = path.join(SHOTS, `${String(++n).padStart(2, "0")}-${name}.png`);
  writeFileSync(file, Buffer.from(r.result.data, "base64"));
  console.log("  screenshot", file);
}
const go = async (url) => {
  await cdp("Page.navigate", { url });
  await waitFor("document.readyState === 'complete'", `load ${url}`);
};
const clickText = (selector, text) =>
  evaluate(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.textContent.includes(${JSON.stringify(text)}) && !e.disabled); if (el) el.click(); return !!el; })()`);

try {
  await connect();
  await cdp("Page.enable");
  await cdp("Runtime.enable");
  await cdp("Network.enable");
  await cdp("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });

  console.log("1. product page, add to cart");
  await go(`${SHOP}/products/meridian-sticker-pack`);
  await waitFor(`!!document.querySelector('h1') && document.querySelector('h1').textContent.includes('Sticker')`, "product page");
  if (!(await clickText("button", "Add to cart"))) throw new Error("No Add to cart button");
  await sleep(500);
  await shot("product-added");

  console.log("2. checkout: details");
  // The checkout fills itself from the details a returning customer saved; the district is a
  // custom dropdown, so set them the same way.
  await evaluate(`localStorage.setItem('meridian-checkout-details', JSON.stringify({ email: 'shopper@example.com', name: 'Ana Mendez', phone: '', line1: '12 Regent Street', line2: '', city: 'Belize City', district: 'Belize' }))`);
  await go(`${SHOP}/checkout`);
  await waitFor(`[...document.querySelectorAll('button')].some(b => b.textContent.includes('Continue to payment'))`, "checkout form");
  await shot("checkout-details");
  await clickText("button", "Continue to payment");

  console.log("3. payment form from the web SDK");
  await waitFor(`!!document.querySelector('#obsidian-payment-form iframe')`, "SDK iframe", 30000);
  await waitFor(`(() => { const b = [...document.querySelectorAll('button')].find(b => b.textContent.trim().startsWith('Pay BZ$')); return b && !b.disabled; })()`, "Pay button", 30000);
  await sleep(2500);
  await shot("payment-form");

  console.log("4. pay: redirected to the sandbox's checkout page");
  await clickText("button", "Pay BZ$");
  await waitFor(`location.pathname.startsWith('/checkout/pay/')`, "the sandbox checkout page", 30000);
  await shot("sandbox-checkout");

  console.log(`5. card, name, code ${CODE}`);
  await evaluate(`(() => { document.querySelector('#card').value = '1234 567 890'; document.querySelector('#name').value = 'Ana Mendez'; document.querySelector('#code').value = ${JSON.stringify(CODE)}; document.querySelector('button[value=pay]').click(); })()`);
  await waitFor(`location.href.startsWith(${JSON.stringify(SHOP)}) && location.pathname === '/checkout/return'`, "the return to the shop", 30000);

  console.log("6. back at the shop");
  const expected = CODE === "123456" ? "Thank you" : "didn't go through";
  await waitFor(`document.body.innerText.includes(${JSON.stringify(expected)})`, `"${expected}"`, 30000);
  await sleep(1000);
  await shot("confirmation");
  const order = new URL(await evaluate("location.href")).searchParams.get("order");
  const status = await (await fetch(`${SHOP}/api/orders/${order}`)).json();
  console.log(`order ${order}: ${status.status}${status.error_code ? ` (${status.error_code})` : ""}`);
  const events = await (await fetch(`${SHOP}/api/orders/${order}/events`)).json();
  for (const e of events.events) console.log(`  - ${e.summary}`);
  await go(`${SHOP}/orders/${order}`);
  await sleep(1500);
  await shot("order-page");
  const ok = CODE === "123456" ? status.status === "paid" : status.status === "failed";
  console.log(ok ? "\nbrowser checkout passed" : "\nbrowser checkout FAILED");
  process.exitCode = ok ? 0 : 1;
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  const interesting = logs.filter((l) => process.env.TRACE || l.startsWith("[error]") || l.startsWith("[exception]") || l.startsWith("[warning]"));
  if (interesting.length) console.log("browser log:\n" + interesting.slice(-40).join("\n"));
  ws?.close();
  chrome.kill();
}
