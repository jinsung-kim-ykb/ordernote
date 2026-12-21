// 서버 설정이 없을 때의 화면 테스트: node --test tests/e2e/local.e2e.mjs
// "그대로 살아 있어야 하는 것" — 로그인 없이 localStorage 만 쓰는 지금 방식, 샘플 모드, ?demo=seed/auto/restore, claude.ai 용 단일 HTML.
// 필요: Playwright, python3(claude.ai 용 빌드). DB·서버는 쓰지 않는다.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { chromium } = createRequire(import.meta.url)("playwright");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".csv": "text/csv; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };

// 저장소를 그대로 내보내는 정적 서버(GitHub Pages 와 같은 구성: web/config.js 는 저장소에 있는 그대로 = 서버 설정 없음)
const requested = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  requested.push(url.pathname);
  const file = path.join(ROOT, decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname));
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end("not found"); }
  res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream", "cache-control": "no-store" });
  res.end(fs.readFileSync(file));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
test.after(async () => { await browser.close(); server.closeAllConnections?.(); server.close(); });

async function newPage(context) {
  const page = await context.newPage();
  page.errors = [];
  page.on("pageerror", (e) => page.errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|net::ERR_/.test(m.text())) page.errors.push(m.text()); });
  return page;
}
const visible = (page, sel) => page.waitForSelector(sel, { state: "visible", timeout: 15000 });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "ko-KR", acceptDownloads: true });

test("저장소의 web/config.js 에는 서버 주소·키가 들어 있지 않다(기본은 서버 없는 모드)", () => {
  const cfg = fs.readFileSync(path.join(ROOT, "web/config.js"), "utf8");
  assert.match(cfg, /supabaseUrl: "",/);
  assert.match(cfg, /supabaseKey: "",/);
});

test("서버 설정이 없으면 로그인 없이 지금처럼 동작한다 (샘플 모드, 새로고침해도 유지)", async () => {
  const page = await newPage(context);
  await page.goto(base);
  await visible(page, "#view-onboard");
  assert.equal(await page.isVisible("#view-auth"), false);
  assert.equal(await page.isVisible("#ob-name-wrap"), true);
  assert.equal(await page.isVisible("#ob-upload-box"), false);
  await page.fill("#ob-name", "테스트유통");
  await page.click("#ob-sample");
  await visible(page, "#results");
  assert.match(await page.textContent("#eval"), /잘못 넣은 줄 0 · 빠진 줄 0/);
  assert.equal(await page.textContent("#k-orders"), "20건");
  assert.equal(await page.textContent("#ws-name"), "테스트유통");
  // 서버 모드에서만 쓰는 것들은 보이지도, 불러오지도 않는다
  for (const sel of ["#sync-status", "#lock-banner", "#conflict-banner", "#legal-links", "#kakao-in", "#kakao-assign", "#ecount-env", "#ecount-send", "#ecount-dialog",
    "#notify-send", "#notify-dialog", "#foot-notify"]) assert.equal(await page.isVisible(sel), false, sel);
  // 거래처 확인서(복사해서 카톡에 붙여넣는 글)는 5단계 이전과 글자 하나까지 같다 — 정답 파일(tests/fixtures/confirm-golden.json)의 "샘플 카톡 내보내기"와 견준다
  await page.click("#tab-confirm");
  const cards = await page.locator('[data-panel="confirm"] article.confirm').evaluateAll((list) => list.map((a) => ({ client: a.querySelector("header strong").textContent, text: a.querySelector("pre").textContent })));
  const golden = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/fixtures/confirm-golden.json"), "utf8"))["샘플 카톡 내보내기"].map((c) => ({ client: c.client, text: c.text.replace("[새벽들유통]", "[테스트유통]") }));
  assert.deepEqual(cards, golden.slice().sort((a, b) => a.client.localeCompare(b.client, "ko")), "화면의 확인서 = 정답 파일(유통사 이름만 이 테스트의 것)");
  assert.equal(await page.isVisible('[data-panel="confirm"] [data-copy]'), true, "복사 방식은 그대로 있다");
  await page.click("#tab-queue");
  // 이카운트 엑셀·복사는 지금처럼 있다. 납품분을 확정해도 "이카운트로 보내기"는 서버 모드에서만 보인다
  assert.equal(await page.isVisible("#dl-erp"), true);
  assert.equal(await page.isVisible("#copy-erp"), true);
  await page.click("#confirm-day");
  await page.waitForFunction(() => /확정했어요/.test(document.querySelector("#progress").textContent));
  assert.equal(await page.isVisible("#ecount-send"), false, "이카운트로 보내기는 서버 모드에서만");
  assert.equal(await page.isVisible("#notify-send"), false, "확인서 알림톡 보내기는 서버 모드에서만");
  // 거래처 화면: 휴대폰 번호 칸과 그 안내는 서버 모드에서만 있다(표가 5단계 이전과 같다)
  await page.click('#nav button[data-view="clients"]');
  assert.deepEqual(await page.locator("#clients-table thead th").allTextContents(), ["거래처명", "카톡 이름", "이카운트 거래처코드", "직전 주문", "직전 주문일", "주문 횟수", ""]);
  assert.equal(await page.locator('#clients-table input[data-f="phone"]').count(), 0);
  assert.equal(await page.isVisible("#clients-phone-hint"), false);
  await page.click('#nav button[data-view="history"]');
  assert.equal(await page.isVisible("#ecount-history"), false);
  assert.equal(await page.isVisible("#notify-history"), false);
  await page.click('#nav button[data-view="settings"]');
  assert.equal(await page.isVisible("#account-card"), false);
  assert.equal(await page.isVisible("#kakao-card"), false, "카카오 채널 수신 설정은 서버 모드에서만");
  assert.equal(await page.isVisible("#ecount-card"), false, "이카운트 연결 설정은 서버 모드에서만");
  assert.equal(await page.isVisible("#notify-card"), false, "알림톡 연결 설정은 서버 모드에서만");
  assert.equal(await page.isVisible("#s-warehouse"), true, "이카운트 업로드(엑셀)의 출하창고 코드는 그대로");
  assert.equal(await page.isVisible("#s-reset"), true);
  assert.equal((await page.textContent("#engine-llm-title")).trim(), "AI 해석 (Anthropic API 키 필요)");
  await page.click('#engine-choice button[data-engine="llm"]');
  assert.equal(await page.isVisible("#s-key"), true, "서버 없는 모드에서는 지금처럼 API 키를 직접 넣는다");
  await page.click('#engine-choice button[data-engine="rule"]');
  assert.ok(!requested.some((p) => /supabase|account\.js|inbound|ecount-ui|notify-ui/.test(p)), `서버 모드 파일을 불러옴: ${requested.filter((p) => /supabase|account\.js|inbound|ecount-ui|notify-ui/.test(p))}`);
  // 저장은 이 브라우저(localStorage)에
  await page.waitForFunction(() => !!localStorage.getItem("ordernote.workspace.v1"));
  assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter((k) => !k.startsWith("ordernote.workspace.v1"))), []);
  await page.reload();
  await visible(page, "#view-settings");
  await page.click('#nav button[data-view="inbox"]');
  await visible(page, "#results");
  assert.equal(await page.textContent("#k-orders"), "20건");
  assert.deepEqual(page.errors, []);
  await page.close();
});

test("?demo=seed 는 채워진 작업공간으로 열리고, ?demo=auto 는 끝까지 재생되고, ?demo=restore 는 원래대로 되돌린다", async () => {
  const page = await newPage(context);
  await page.goto(`${base}/?demo=seed`);
  await visible(page, "#view-inbox");
  assert.match(await page.textContent("#data-info"), /거래처 \d+곳 · 확정 18일/);
  assert.equal(await page.textContent("#ws-name"), "새벽들유통");
  await page.goto(`${base}/?demo=auto&speed=4`);
  await page.waitForFunction(() => /데모 끝|데모 중단/.test(document.querySelector("#demo-step")?.textContent || ""), null, { timeout: 240000 });
  assert.match(await page.textContent("#demo-step"), /데모 끝/);
  assert.match(await page.textContent("#data-info"), /확정 19일/, "데모 중 1일차 납품분을 확정했다");
  assert.deepEqual(page.errors, []);
  await page.goto(`${base}/?demo=restore`);
  await visible(page, "#view-inbox");
  assert.equal(await page.textContent("#ws-name"), "테스트유통", "데모 전의 작업공간(샘플)으로 돌아온다");
  assert.equal(await page.isVisible("#sample-banner"), true);
  await page.close();
});

test("거래처 표: 칸을 고치고 Tab 을 누르면 커서가 다음 칸으로 간다(표를 다시 그려도 커서를 잃지 않는다). 이름을 바꿔도 그 줄의 다음 칸으로 간다", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "ko-KR" });
  const page = await newPage(ctx);
  await page.goto(`${base}/?demo=seed`);
  await visible(page, "#view-inbox");
  await page.click('#nav button[data-view="clients"]');
  await visible(page, "#clients-table tbody tr");
  const first = await page.locator("#clients-table tbody tr").first().getAttribute("data-name");
  const cell = (name, f) => `#clients-table tr[data-name="${name}"] input[data-f="${f}"]`;
  const active = () => page.evaluate(() => { const a = document.activeElement; return a && a.dataset ? [a.closest("tr")?.dataset.name || null, a.dataset.f || null] : [null, null]; });
  // 이카운트 거래처코드 → Tab → 같은 줄의 다음 칸(직전 주문 입력)
  await page.click(cell(first, "erp"));
  await page.keyboard.type("C-7777");
  await page.keyboard.press("Tab");
  await page.waitForFunction(([n]) => document.activeElement?.closest?.("tr")?.dataset.name === n && document.activeElement.dataset.f === "last", [first]);
  assert.deepEqual(await active(), [first, "last"]);
  assert.equal(await page.inputValue(cell(first, "erp")), "C-7777", "고친 값은 저장되어 다시 그린 표에도 있다");
  // 카톡 이름 → Tab → 이카운트 거래처코드
  await page.click(cell(first, "kakao"));
  await page.keyboard.press("End");
  await page.keyboard.type(", 시험이름");
  await page.keyboard.press("Tab");
  await page.waitForFunction(([n]) => document.activeElement?.closest?.("tr")?.dataset.name === n && document.activeElement.dataset.f === "erp", [first]);
  assert.match(await page.inputValue(cell(first, "kakao")), /시험이름/);
  // 거래처 이름을 바꾸고 Tab → 바뀐 이름의 줄, 다음 칸(카톡 이름)
  await page.click(cell(first, "name"));
  await page.keyboard.press("Control+A");
  await page.keyboard.type("포커스시험식당");
  await page.keyboard.press("Tab");
  await page.waitForFunction(() => document.activeElement?.closest?.("tr")?.dataset.name === "포커스시험식당" && document.activeElement.dataset.f === "kakao");
  assert.deepEqual(await active(), ["포커스시험식당", "kakao"]);
  assert.equal(await page.isVisible(`#clients-table tr[data-name="${first}"]`), false);
  assert.equal((await page.textContent("#error")).trim(), "", "오류 띠가 뜨지 않는다");
  assert.deepEqual(page.errors, []);
  await ctx.close();
});

test("claude.ai 용 단일 HTML(web/build_artifact.py)이 만들어지고 그 안에서도 동작한다", async () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ordernote-artifact-")), "artifact.html");
  const r = spawnSync("python3", [path.join(ROOT, "web/build_artifact.py"), out], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const html = fs.readFileSync(out, "utf8");
  assert.ok(!/<script[^>]+src="web\//.test(html), "web/ 의 스크립트 태그는 남지 않는다(전부 인라인)");
  assert.ok(!/supabaseUrl/.test(html.replace(/CONFIG\.supabaseUrl/g, "")), "서버 설정은 들어가지 않는다");
  const ctx = await browser.newContext({ locale: "ko-KR" });
  await ctx.addInitScript(() => { window.claude = { use: async () => null }; });     // claude.ai 화면 흉내(기능은 꺼진 상태)
  const page = await newPage(ctx);
  await page.goto(pathToFileURL(out).href);
  await visible(page, "#view-onboard");
  assert.equal(await page.isVisible("#view-auth"), false);
  await page.click("#ob-sample");
  await visible(page, "#results");
  assert.match(await page.textContent("#eval"), /잘못 넣은 줄 0 · 빠진 줄 0/);
  assert.equal(await page.isVisible("#print-picking"), false, "claude.ai 화면에서는 인쇄 버튼을 숨긴다(기존 동작)");
  assert.deepEqual(page.errors, []);
  await ctx.close();
});
