import { unzipSync } from "fflate";
import { chromium } from "playwright";
import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile, mkdir, cp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";
import sharp from "sharp";
import { createHash } from "node:crypto";
await mkdir("test-results", { recursive: true });
const pixel = await sharp(
  Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="560"><rect width="800" height="560" fill="#FFE500"/><circle cx="665" cy="120" r="170" fill="#171717"/><path d="M70 400L260 185l190 215z" fill="#171717"/><text x="65" y="490" fill="#171717" font-family="sans-serif" font-size="68" font-weight="bold">SAMPLE IMAGE</text></svg>',
  ),
)
  .png()
  .toBuffer();
let block = true;
const server = createServer((req, res) => {
  if (req.url.startsWith("/slow")) {
    setTimeout(() => {
      res.setHeader("Content-Type", "image/png");
      res.end(pixel);
    }, 2000);
  } else if (req.url.startsWith("/image")) {
    res.setHeader("Content-Type", "image/png");
    res.end(pixel);
  } else if (req.url === "/broken.png") {
    if (block) {
      res.statusCode = 403;
      res.end("Blocked");
    } else {
      res.setHeader("Content-Type", "image/png");
      res.end(pixel);
    }
  } else {
    res.setHeader("Content-Type", "text/html");
    res.end(
      `<h1>Image fixtures</h1><img id="one" width="120" height="120" src="/image.png"><img src="/image.png"><picture><source srcset="/image-large.png 2000w"><img src="/image-small.png" width="80" height="80"></picture><div style="width:100px;height:100px;background:url('/image-bg.png')"></div><a id="normal" href="#unchanged">Normal link</a><script>const blob=new Blob([Uint8Array.from(atob('${pixel.toString("base64")}'),c=>c.charCodeAt(0))],{type:'image/png'});const img=new Image();img.id='blob';img.src=URL.createObjectURL(blob);document.body.append(img);</script>`,
    );
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const origin = `http://127.0.0.1:${port}`;
const instagram = "https://www.instagram.com/p/piclatch-test/";
const temp = await mkdtemp(join(tmpdir(), "piclatch-test-"));
const extension = join(temp, "extension");
await cp("dist/chromium", extension, { recursive: true });
// Test-only host grant avoids automating browser-native permission approval. Production manifest stays optional-only.
const manifest = JSON.parse(await readFile(join(extension, "manifest.json")));
manifest.host_permissions = [origin + "/*", "https://www.instagram.com/*"];
await writeFile(join(extension, "manifest.json"), JSON.stringify(manifest));
const context = await chromium.launchPersistentContext(join(temp, "profile"), {
  channel: "chromium",
  headless: true,
  args: [
    `--disable-extensions-except=${extension}`,
    `--load-extension=${extension}`,
  ],
  acceptDownloads: true,
  viewport: { width: 1280, height: 900 },
});
const errors = [];
context.on("page", (p) => p.on("pageerror", (e) => errors.push(e.message)));
try {
  let worker =
    context.serviceWorkers()[0] ||
    (await context.waitForEvent("serviceworker"));
  const id = new URL(worker.url()).host;
  const ext = `chrome-extension://${id}/`;
  const page = await context.newPage();
  await page.goto(origin);
  await page.waitForLoadState("networkidle");
  const tabId = await worker.evaluate(
    async (origin) =>
      (await chrome.tabs.query({})).find((t) => t.url?.startsWith(origin)).id,
    origin,
  );
  const ui = await context.newPage();
  await ui.goto(ext + "collection.html?tab=" + tabId);
  await ui.locator(".image-card").first().waitFor();
  assert.equal(await ui.locator(".image-card").count(), 4);
  await ui.screenshot({ path: "test-results/collection.png", fullPage: true });
  await ui.getByRole("button", { name: "Select visible" }).click();
  await ui.getByRole("button", { name: "Download 4 images as ZIP" }).click();
  await ui.waitForFunction(() =>
    document.querySelector("#progress").textContent.includes("ZIP saved"),
  );
  const zipDownloads = await worker.evaluate(() => chrome.downloads.search({}));
  assert.equal(zipDownloads.length, 1);
  const zip = unzipSync(
    new Uint8Array(await readFile(zipDownloads[0].filename)),
  );
  assert.equal(Object.keys(zip).length, 4);
  for (const entry of Object.values(zip))
    assert.deepEqual(Buffer.from(entry), pixel);
  const prior = (await worker.evaluate(() => chrome.downloads.search({})))
    .length;
  await page.locator("#one").click({ modifiers: ["Alt"] });
  for (let i = 0; i < 60; i++) {
    const ds = await worker.evaluate(() => chrome.downloads.search({}));
    if (
      ds.length > prior &&
      ds.sort((a, b) => b.id - a.id)[0].state === "complete"
    )
      break;
    await page.waitForTimeout(100);
  }
  const ds = await worker.evaluate(() => chrome.downloads.search({}));
  assert.equal(ds.length, prior + 1);
  const saved = ds.sort((a, b) => b.id - a.id)[0];
  assert.equal(saved.state, "complete");
  assert.equal(
    createHash("sha256")
      .update(await readFile(saved.filename))
      .digest("hex"),
    createHash("sha256").update(pixel).digest("hex"),
  );
  await page.locator("#pluck-feedback").waitFor();
  await page.screenshot({ path: "test-results/success.png" });
  await worker.evaluate(async () => {
    const p = (await chrome.storage.local.get("preferences")).preferences;
    await chrome.storage.local.set({ preferences: { ...p, paused: true } });
  });
  await page.waitForTimeout(100);
  const count = (await worker.evaluate(() => chrome.downloads.search({})))
    .length;
  await page.locator("#one").click({ modifiers: ["Alt"] });
  await page.waitForTimeout(200);
  assert.equal(
    (await worker.evaluate(() => chrome.downloads.search({}))).length,
    count,
  );
  await page.locator("#normal").click();
  assert.ok(page.url().endsWith("#unchanged"));
  await worker.evaluate(async () => {
    const p = (await chrome.storage.local.get("preferences")).preferences;
    await chrome.storage.local.set({ preferences: { ...p, paused: false } });
  });
  const collectionId = await ui.evaluate(() =>
    chrome.tabs.getCurrent().then((t) => t.id),
  );
  await ui.evaluate(
    async ({ origin, tabId, collection }) =>
      chrome.runtime.sendMessage({
        type: "save",
        tabId,
        collection,
        images: [
          {
            url: origin + "/broken.png",
            name: "broken",
            width: 1,
            height: 1,
            format: "PNG",
          },
        ],
      }),
    { origin, tabId, collection: collectionId },
  );
  async function waitJobs(predicate) {
    for (let n = 0; n < 100; n++) {
      const jobs = await ui.evaluate(
        (collection) =>
          chrome.runtime.sendMessage({ type: "jobs", collection }),
        collectionId,
      );
      if (predicate(jobs)) return jobs;
      await ui.waitForTimeout(100);
    }
    throw Error("Queue did not reach expected state");
  }
  await waitJobs((j) => j.some((x) => x.state === "failed"));
  await ui.screenshot({ path: "test-results/failure.png", fullPage: true });
  block = false;
  await ui.getByRole("button", { name: "Retry failed" }).click();
  await waitJobs((j) => j.every((x) => x.state === "complete"));
  await ui.evaluate(
    async ({ origin, tabId, collection }) =>
      chrome.runtime.sendMessage({
        type: "save",
        tabId,
        collection,
        images: Array.from({ length: 8 }, (_, n) => ({
          url: origin + "/slow" + n + ".png",
          name: "slow",
          width: 1,
          height: 1,
          format: "PNG",
        })),
      }),
    { origin, tabId, collection: collectionId },
  );
  await ui.getByRole("button", { name: "Cancel queue" }).click();
  const cancelled = await waitJobs(
    (j) =>
      j.filter((x) => x.image.url.includes("/slow") && x.state === "cancelled")
        .length === 8,
  );
  assert.equal(
    cancelled.filter(
      (j) =>
        j.image.url.includes("/slow") &&
        ["active", "queued", "starting"].includes(j.state),
    ).length,
    0,
  );
  // Verify partial ZIP results and cancel during image fetching.
  block = true;
  await page.evaluate((origin) => {
    for (const [id, url] of [
      ["bad", "/broken.png"],
      ["slow1", "/slow-a.png"],
      ["slow2", "/slow-b.png"],
    ]) {
      const img = document.createElement("img");
      img.id = id;
      img.src = origin + url;
      document.body.append(img);
    }
  }, origin);
  await ui.getByRole("button", { name: "Refresh after scrolling" }).click();
  await ui.locator(".image-card").nth(6).waitFor();
  await ui
    .getByRole("checkbox", { name: "Select image.png", exact: true })
    .check();
  await ui
    .getByRole("checkbox", { name: "Select broken.png", exact: true })
    .check();
  await ui.getByRole("button", { name: "Download 2 images as ZIP" }).click();
  await ui.waitForFunction(
    () =>
      document.querySelector("#progress").textContent.includes("ZIP saved") &&
      document
        .querySelector("#progress")
        .textContent.includes("1 images failed"),
  );
  await ui.getByRole("button", { name: "Clear selection" }).click();
  await ui
    .getByRole("checkbox", { name: "Select slow-a.png", exact: true })
    .check();
  await ui
    .getByRole("checkbox", { name: "Select slow-b.png", exact: true })
    .check();
  const beforeCancel = (
    await worker.evaluate(() => chrome.downloads.search({}))
  ).length;
  await ui.getByRole("button", { name: "Download 2 images as ZIP" }).click();
  await ui.waitForFunction(() => document.querySelector("#download").disabled);
  await ui.getByRole("button", { name: "Cancel queue" }).click();
  await ui.waitForFunction(() =>
    document.querySelector("#progress").textContent.includes("ZIP cancelled"),
  );
  assert.equal(
    (await worker.evaluate(() => chrome.downloads.search({}))).length,
    beforeCancel,
  );
  await ui.goto(ext + "onboarding.html");
  await ui.screenshot({ path: "test-results/onboarding.png", fullPage: true });
  await ui.goto(ext + "about.html");
  await ui.screenshot({ path: "test-results/about.png", fullPage: true });
  assert.ok(
    await ui
      .getByRole("heading", { name: "Copyright & responsible use" })
      .count(),
  );
  await ui.addInitScript(
    ({ tabId, origin }) => {
      chrome.tabs.query = async () => [{ id: tabId, url: origin }];
      const real = chrome.permissions.contains.bind(chrome.permissions);
      chrome.permissions.contains = async (permission) => {
        const mode = localStorage.getItem("permission-test");
        if (mode === "all") return true;
        if (mode === "none") return false;
        return real(permission);
      };
    },
    { tabId, origin },
  );
  await ui.goto(ext + "popup.html");
  await ui.locator("#pause").waitFor();
  await ui.locator("#mode-label").waitFor();
  assert.equal(
    await ui.locator("#access-actions").isVisible(),
    false,
    "site grant hides redundant access buttons",
  );
  assert.equal(await ui.getByText("THE GOOD STUFF, KEPT.").count(), 0);
  await ui.evaluate(() => localStorage.setItem("permission-test", "all"));
  await ui.reload();
  await ui.locator("#mode-label").waitFor();
  assert.equal(await ui.locator("#access-actions").isVisible(), false);
  await ui.locator("summary").click();
  assert.equal(
    await ui.locator("#all").isVisible(),
    false,
    "all-site grant hides enable-all option",
  );
  await ui.evaluate(() => localStorage.setItem("permission-test", "none"));
  await ui.reload();
  await ui.locator("#mode-label").waitFor();
  assert.equal(await ui.locator("#activate").isVisible(), true);
  assert.equal(await ui.locator("#site").isVisible(), true);
  await ui.evaluate(() => localStorage.setItem("permission-test", "all"));
  await ui.reload();
  await ui.locator("#mode-label").waitFor();

  await ui.screenshot({ path: "test-results/popup.png" });

  // Instagram post overlays and embed links can receive the click instead of the image.
  const postPhoto = origin + "/image-post.png?token=signed%2Bpost";
  const nextPhoto = origin + "/image-next.png?token=signed%2Bnext";
  const embedPhoto = origin + "/image-embed.png?token=signed%2Bembed";
  await context.route(instagram, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<style>
        ._aagu, .EmbeddedMedia { display:block; position:relative; width:300px; height:220px; }
        img, #overlay, #unrelated { position:absolute; inset:0; width:100%; height:100%; }
        .EmbeddedMedia img { pointer-events:none; }
        img.inactive { opacity:0; }
        button { position:absolute; right:0; top:0; }
      </style>
      <div class="_aagu">
        <div class="_aagv"><img src="${postPhoto}"><img class="inactive" src="${nextPhoto}"></div>
        <div id="overlay"></div>
        <button onclick="for (const img of this.parentNode.querySelectorAll('img')) img.classList.toggle('inactive'); this.textContent='Advanced'">Next</button>
      </div>
      <a class="EmbeddedMedia" href="#embed"><img src="${embedPhoto}"></a>
      <div class="_aagu"><img src="${origin}/image-covered.png"></div>
      <div id="unrelated" onclick="this.dataset.clicked='true'" style="inset:448px 8px auto; width:300px; height:220px;"></div>`,
    }),
  );
  const instagramPage = await context.newPage();
  await instagramPage.goto(instagram);
  await instagramPage.waitForLoadState("networkidle");
  async function checkPhotoDownload(selector, url) {
    await instagramPage.locator(selector).click({ modifiers: ["Alt"] });
    let saved;
    for (let i = 0; i < 60; i++) {
      [saved] = await worker.evaluate(
        (url) => chrome.downloads.search({ url }),
        url,
      );
      if (saved?.state === "complete") break;
      await instagramPage.waitForTimeout(100);
    }
    assert.equal(saved?.state, "complete", `${selector} should save the photo`);
    assert.deepEqual(await readFile(saved.filename), pixel);
    assert.equal(instagramPage.url(), instagram);
  }
  await checkPhotoDownload("#overlay", postPhoto);
  await instagramPage.getByRole("button", { name: "Next" }).click({
    modifiers: ["Alt"],
  });
  await instagramPage.getByRole("button", { name: "Advanced" }).waitFor();
  await checkPhotoDownload("#overlay", nextPhoto);
  await checkPhotoDownload(".EmbeddedMedia", embedPhoto);
  await instagramPage.locator("#unrelated").click({ modifiers: ["Alt"] });
  await instagramPage.locator('#unrelated[data-clicked="true"]').waitFor();
  const instagramTabId = await worker.evaluate(
    async (url) => (await chrome.tabs.query({ url }))[0].id,
    instagram,
  );
  const instagramCollection = await context.newPage();
  await instagramCollection.goto(ext + "collection.html?tab=" + instagramTabId);
  await instagramCollection
    .getByRole("checkbox", { name: "Select image-post.png", exact: true })
    .waitFor();
  await instagramCollection
    .getByRole("checkbox", { name: "Select image-embed.png", exact: true })
    .waitFor();

  assert.deepEqual(errors, []);
  await writeFile(
    "test-results/browser.json",
    JSON.stringify(
      {
        passed: true,
        scenarios: [
          "discovery: responsive/background/blob/deduplication",
          "multi-selection ZIP: 4 original images with byte integrity",
          "Alt-click and completion feedback",
          "Instagram carousel photos and embed links save original bytes without intercepting controls",
          "download byte integrity",
          "pause",
          "normal links",
          "403 failure and successful retry",
          "cancel queued and active downloads",
          "onboarding/popup/about rendering",
          "popup site/all/no-access states",
          "copyright notice and removed tagline",
          "partial ZIP with failure count",
          "ZIP fetch cancellation without archive download",
        ],
        pageErrors: errors,
      },
      null,
      2,
    ),
  );
  console.log("Browser integration passed. Screenshots: test-results/");
} finally {
  await context.close();
  server.close();
  await rm(temp, { recursive: true, force: true });
}
