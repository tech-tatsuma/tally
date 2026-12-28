import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

async function render() {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);
  return worker.fetch(
    new Request("http://localhost/", { headers: { accept: "text/html" } }),
    { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) } },
    { waitUntil() {}, passThroughOnException() {} },
  );
}

test("server-renders the authenticated application shell", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/i);
  const html = await response.text();
  assert.match(html, /<title>tally — 今日の残高を、楽しみに開く<\/title>/i);
  assert.match(html, /安全なセッションを確認しています/);
  assert.match(html, /class="auth-shell"/);
  assert.doesNotMatch(html, /codex-preview|react-loading-skeleton/i);
});

test("includes login, password recovery, profile, and role-aware management", async () => {
  const [app, css] = await Promise.all([
    readFile(new URL("../app/wallet-app.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
  ]);
  assert.match(app, /mode === "register"/);
  assert.match(app, /\/auth\/forgot-password/);
  assert.match(app, /プロフィールを編集/);
  assert.match(app, /カテゴリを追加/);
  assert.match(app, /user\.role === "admin"/);
  assert.match(app, /MCP連携/);
  assert.match(app, /PayPay CSVを読み込む/);
  assert.match(app, /重複候補/);
  assert.match(app, /bulk-category/);
  assert.match(app, /まとめて変更/);
  assert.match(app, /まとめて削除/);
  assert.match(app, /sortTransactionsByDate/);
  assert.match(app, /取引日が新しい順/);
  assert.match(app, /data-category-id/);
  assert.match(app, /data-bar-kind/);
  assert.match(css, /cashflow-panel/);
  assert.doesNotMatch(
    css,
    /conic-gradient\(#2d4b9b 0 42%,#00c4cc 42% 66%/,
  );
});

test("declares the PWA manifest and iOS touch icon", async () => {
  const html = await (await render()).text();
  assert.match(html, /rel="manifest"[^>]*href="[^"]*manifest\.webmanifest"/);
  assert.match(html, /rel="apple-touch-icon"[^>]*href="[^"]*tally-receipt-180\.png"/);
  const manifest = JSON.parse(await readFile(new URL("../public/manifest.webmanifest", import.meta.url), "utf8"));
  assert.equal(manifest.display, "standalone");
  for (const size of [180, 192, 512]) {
    const png = await readFile(new URL(`../public/tally-receipt-${size}.png`, import.meta.url));
    assert.equal(png.subarray(1,4).toString(), "PNG");
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
    if (size !== 180) assert.ok(manifest.icons.some(icon => icon.src === `/tally-receipt-${size}.png` && icon.sizes === `${size}x${size}`));
  }
});
