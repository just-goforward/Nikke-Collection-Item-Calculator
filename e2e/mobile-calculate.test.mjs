import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { build } from "esbuild";

test("mobile Calculate keeps the keyboard stable until activation and submits the committed values", async (t) => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("./mobile-calculate.fixture.tsx", import.meta.url))],
    bundle: true, write: false, jsx: "automatic", format: "iife",
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
  });
  const browser = await chromium.launch({
    chromiumSandbox: true,
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: "block", hasTouch: true, isMobile: true,
    viewport: { width: 384, height: 720 } });
  await page.setContent('<meta name="viewport" content="width=device-width, initial-scale=1"><main id="root"></main>');
  await page.addScriptTag({ content: outputFiles[0].text });
  const button = page.locator(".mobile-action-bar.mode-calculate button").last();
  const yellow = page.locator("#yellowStock");
  const exp = page.locator("#currentExp");
  const runs = async () => JSON.parse(await page.locator("#runs").textContent());
  const session = await page.context().newCDPSession(page);
  const start = async () => {
    const box = await button.boundingBox();
    assert(box);
    await session.send("Input.dispatchTouchEvent", { type: "touchStart",
      touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  const end = (type) => session.send("Input.dispatchTouchEvent", { type, touchPoints: [] });

  await expect(button).toBeDisabled();
  await page.locator("#blueStock").fill("400");
  await page.locator("#purpleStock").fill("200");
  await yellow.fill("50");
  await start();
  assert.equal(await page.evaluate(() => document.activeElement.id), "yellowStock", "touch start blurred the stock field");
  await end("touchCancel");
  await expect(yellow).toBeFocused();
  assert.deepEqual(await runs(), []);
  await start();
  await end("touchEnd");
  await expect(yellow).not.toBeFocused();
  assert.deepEqual((await runs()).map(r => [r.start.level, r.stock]), [[0, { blue: 400, purple: 200, yellow: 50 }]]);

  await exp.fill("763");
  await button.tap();
  await expect(exp).toHaveValue("700");
  assert.equal((await runs())[1].start.exp, 700);
  // Some browsers and assistive controls activate a button without first giving it focus.
  await exp.fill("1200");
  await button.evaluate(el => el.click());
  await expect(exp).toHaveValue("900");
  assert.equal((await runs())[2].start.exp, 900);
  await yellow.fill("100001");
  await button.evaluate(el => el.click());
  await expect(yellow).toHaveValue("100000");
  assert.equal((await runs())[3].stock.yellow, 100000);
  await yellow.fill("invalid");
  await button.tap();
  assert.equal((await runs())[4].stock.yellow, 100000);
  await button.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  assert.equal((await runs()).length, 7);

  // A mouse press that leaves the button must neither commit nor calculate.
  await yellow.fill("51");
  await button.hover();
  await page.mouse.down();
  await expect(yellow).toBeFocused();
  await page.mouse.move(1, 1);
  await page.mouse.up();
  assert.equal((await runs()).length, 7);
  await yellow.press("Enter");
  await expect.poll(async () => (await runs()).length).toBe(8);
  assert.equal((await runs())[7].stock.yellow, 51);
});
