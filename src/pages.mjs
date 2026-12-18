// The sandbox's HTML: the stand-in for Obsidian Pay's checkout page, and the console at "/".
import { SANDBOX_CODE } from "./core.mjs";
import { escapeHtml as h, money } from "./util.mjs";

const STONE = `<svg viewBox="0 0 240 240" width="28" height="28" aria-hidden="true"><polygon points="120,120 120,20 206.6,70" fill="#7e1dfb"/><polygon points="120,120 206.6,70 206.6,170" fill="#a266fc"/><polygon points="120,120 206.6,170 120,220" fill="#5b13c0"/><polygon points="120,120 120,220 33.4,170" fill="#7e1dfb"/><polygon points="120,120 33.4,170 33.4,70" fill="#5b13c0"/><polygon points="120,120 33.4,70 120,20" fill="#a266fc"/></svg>`;

const STYLE = `
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f7f5ff;color:#211338}
a{color:#7e1dfb}.wrap{max-width:460px;margin:0 auto;padding:24px 16px 48px}.wide{max-width:860px}
.ribbon{background:#211338;color:#fff;text-align:center;font-size:13px;padding:8px 12px}
.ribbon b{color:#c8a4fe}.brand{display:flex;align-items:center;gap:10px;font-weight:600;font-size:18px;margin:8px 0 20px}
.card{background:#fff;border:1px solid #e7e0f3;border-radius:14px;padding:22px;margin-bottom:16px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:0 0 10px}.muted{color:#6d6486;font-size:14px}
.amount{font-size:30px;font-weight:700;margin:6px 0 2px}label{display:block;font-size:13px;font-weight:600;margin:14px 0 6px}
input{width:100%;padding:11px 12px;border:1px solid #d9d0ea;border-radius:9px;font:inherit}input:focus{outline:2px solid #7e1dfb;border-color:transparent}
.row{display:flex;gap:8px}.choice{flex:1;border:1px solid #d9d0ea;border-radius:9px;padding:10px;text-align:center;cursor:pointer;font-size:14px}
.choice input{display:none}.choice:has(input:checked){border-color:#7e1dfb;background:#f3ecff;font-weight:600}
button{width:100%;margin-top:18px;padding:13px;border:0;border-radius:10px;background:#7e1dfb;color:#fff;font:600 15px system-ui;cursor:pointer}
button.ghost{background:transparent;color:#6d6486;margin-top:6px;font-weight:500}
table{width:100%;border-collapse:collapse;font-size:14px}td,th{text-align:left;padding:7px 4px;border-top:1px solid #eee7fb;vertical-align:top}
code,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;word-break:break-all}
.test{background:#fff8e6;border:1px dashed #e0b84a;border-radius:12px;padding:14px 16px;font-size:14px}
.err{background:#fdecec;color:#9b1c1c;border-radius:9px;padding:10px 12px;margin-top:12px;font-size:14px}
.grid{display:grid;gap:16px}@media(min-width:760px){.grid{grid-template-columns:1fr 1fr}}
`;

const page = (title, body, wide = false) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${h(title)} · Obsidian Pay Sandbox</title><style>${STYLE}</style></head><body>
<div class="ribbon"><b>Sandbox.</b> Test data only: no real money moves and no real card is charged.</div>
<div class="wrap${wide ? " wide" : ""}">${body}</div></body></html>`;

/** Obsidian Pay's checkout page, in the sandbox: card details are checked against test values. */
export function checkoutPage({ payment, merchant, error = "" }) {
  return page(
    "Checkout",
    `<div class="brand">${STONE} Obsidian Pay</div>
<div class="card">
  <div class="muted">Paying ${h(merchant?.name || "a merchant")}</div>
  <div class="amount">${h(money(payment.amount, payment.currency))}</div>
  <form method="post" autocomplete="off">
    <label for="card">Obsidian Pay card number</label>
    <input id="card" name="card_number" inputmode="numeric" placeholder="1234 567 890" required>
    <label for="name">Name on the card</label>
    <input id="name" name="holder_name" required>
    <label>Confirm with</label>
    <div class="row">
      <label class="choice"><input type="radio" name="method" value="email" checked> A code by email</label>
      <label class="choice"><input type="radio" name="method" value="authenticator"> Authenticator app</label>
    </div>
    <label for="code">One-time code</label>
    <input id="code" name="code" inputmode="numeric" maxlength="6" placeholder="6 digits" required>
    ${error ? `<div class="err">${h(error)}</div>` : ""}
    <button type="submit" name="action" value="pay">Pay ${h(money(payment.amount, payment.currency))}</button>
  </form>
  <form method="post"><button class="ghost" type="submit" name="action" value="cancel">Cancel and return to the store</button></form>
</div>
<div class="test"><b>Test values</b><br>
Any card number and name. Then the code decides what happens:
<table>
<tr><td><code>${SANDBOX_CODE}</code></td><td>Succeeds</td></tr>
<tr><td><code>000000</code></td><td>Declined (<code>declined</code>)</td></tr>
<tr><td><code>999999</code></td><td>Times out (<code>expired</code>)</td></tr>
<tr><td>anything else</td><td>Can't be verified (<code>card_not_verified</code>)</td></tr>
</table></div>`,
  );
}

export function messagePage(title, text) {
  return page(title, `<div class="brand">${STONE} Obsidian Pay</div><div class="card"><h1>${h(title)}</h1><p class="muted">${h(text)}</p></div>`);
}

/** The console: what the sandbox is, the shared test values, and getting your own keys. */
export function consolePage({ publicUrl, shared, created }) {
  const keys = (m) => `<table>
<tr><td>API key (secret)</td><td><code>${h(m.api_key)}</code></td></tr>
<tr><td>Publishable key</td><td><code>${h(m.publishable_key)}</code></td></tr>
<tr><td>Signing key</td><td><code>${h(m.signing_key)}</code></td></tr>
<tr><td>Merchant ID</td><td><code>${h(m.merchant_id)}</code></td></tr>
${m.webhook_url ? `<tr><td>Webhook URL</td><td><code>${h(m.webhook_url)}</code></td></tr>` : ""}</table>`;
  return page(
    "Console",
    `<div class="brand">${STONE} Obsidian Pay Sandbox</div>
<p class="muted">A test copy of Obsidian Pay's two APIs. Build and test an integration against it, then switch the base URL
and keys to go live. Data is test data, kept for a while and then cleared.</p>
${created ? `<div class="card" style="border-color:#7e1dfb"><h2>Your sandbox keys</h2><p class="muted">Copy them now: they aren't shown again.</p>${keys(created)}</div>` : ""}
<div class="grid">
<div class="card"><h2>Payments API</h2><p class="muted">For merchants: payments, refunds, webhooks, and the web SDK.</p>
<table><tr><td>Base URL</td><td><code>${h(publicUrl)}</code></td></tr>
<tr><td>Web SDK</td><td><code>https://websdk.obsidianpay.bz/HyperLoader.js</code> with <code>customBackendUrl: "${h(publicUrl)}"</code></td></tr></table></div>
<div class="card"><h2>Obsidian Pay API</h2><p class="muted">For apps acting for a signed-in person.</p>
<table><tr><td>Base URL</td><td><code>${h(publicUrl)}/api/v1</code></td></tr>
<tr><td>Test accounts</td><td><code>ana@sandbox.obsidianpay.bz</code>, <code>ben@sandbox.obsidianpay.bz</code><br>password <code>sandbox-password</code></td></tr>
<tr><td>Authenticator code</td><td><code>${SANDBOX_CODE}</code></td></tr>
<tr><td>A merchant to pay</td><td><code>mer_meridian</code></td></tr></table></div>
</div>
<div class="card"><h2>Shared test keys</h2><p class="muted">Anyone can use these, so anyone can see what's made with them. Get your own below for
webhooks of your own.</p>${keys(shared)}</div>
<div class="card"><h2>Get your own keys</h2>
<form method="post" action="/sandbox/merchants">
<label for="n">Store name</label><input id="n" name="name" placeholder="My test store" required maxlength="60">
<label for="w">Webhook URL <span class="muted">(optional, https)</span></label><input id="w" name="webhook_url" type="url" placeholder="https://example.com/webhooks/obsidianpay">
<label for="r">Default return URL <span class="muted">(optional)</span></label><input id="r" name="return_url" type="url" placeholder="https://example.com/checkout/return">
<button type="submit">Create keys</button></form></div>
<div class="card"><h2>Test values</h2><table>
<tr><td>Checkout code <code>${SANDBOX_CODE}</code></td><td>Payment succeeds</td></tr>
<tr><td>Checkout code <code>000000</code> / <code>999999</code></td><td>Declined / expired</td></tr>
<tr><td>Refund reason containing <code>insufficient</code></td><td>Fails with <code>insufficient_balance</code></td></tr>
<tr><td>Refund reason containing <code>pending</code></td><td>Pending, then succeeds after 10 seconds</td></tr>
<tr><td>Reference refund with <code>missing</code> in the reference</td><td>Fails with <code>purchase_not_found</code></td></tr>
</table></div>
<p class="muted">Documentation: <a href="https://obsidianpay.github.io/core-docs/developers/sandbox/">the sandbox guide</a>.</p>`,
    true,
  );
}
