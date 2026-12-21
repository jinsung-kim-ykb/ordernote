// 이카운트 업로드 엑셀·붙여넣기용 복사의 결과를 고정하는 화면 테스트: node --test tests/e2e/erp-excel.e2e.mjs
//
// 4단계에서 "이카운트 서식의 줄을 만드는 규칙"을 서버와 함께 쓰려고 web/app.js 에서 web/ecount.js 로 옮겼다.
// 옮기기 **전의** 화면이 낸 결과를 tests/fixtures/ecount-golden.json 에 그대로 적어 두었고(정답),
// 이 테스트는 지금 화면이 내려받는 엑셀과 복사한 글이 그 정답과 글자 하나까지 같은지 본다.
//   A. 샘플 그대로(거래처코드·출하창고 없음)
//   B. 출하창고 코드 + 거래처코드 두 곳(나머지는 "거래처코드 없음") + 이카운트 품목코드 한 개 + 담당자가 직접 고른 줄("직접 고름")
// 정답 파일에는 그때의 작업공간(브라우저에 저장된 그대로)도 들어 있어서, web/ecount.test.cjs 가 같은 입력으로 Node 에서도 대조한다.
//
// 정답을 다시 만들려면(규칙을 일부러 바꿨을 때만): UPDATE_GOLDEN=1 node --test tests/e2e/erp-excel.e2e.mjs
// 필요: Playwright. DB·서버는 쓰지 않는다(서버 설정 없는 모드).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const ExcelJS = require(path.join(ROOT, "web/vendor/exceljs.min.js"));
const GOLDEN = path.join(ROOT, "tests/fixtures/ecount-golden.json");
const UPDATE = process.env.UPDATE_GOLDEN === "1";
const EXTRA_ORDER = "\n[가람식당] [2026-10-17 23:05]\n모레 대파 4단 양파 2망 따로 보내주세요\n---\n";
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".csv": "text/csv; charset=utf-8", ".txt": "text/plain; charset=utf-8" };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const file = path.join(ROOT, decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname));
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end("not found"); }
  res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream", "cache-control": "no-store" });
  res.end(fs.readFileSync(file));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
test.after(async () => { await browser.close(); server.closeAllConnections?.(); server.close(); });

const visible = (page, sel) => page.waitForSelector(sel, { state: "visible", timeout: 15000 });
const setValue = async (page, sel, value) => { await page.fill(sel, value); await page.dispatchEvent(sel, "change"); };

/** 지금 화면이 내는 이카운트 결과: 붙여넣기용 복사(TSV), 내려받은 엑셀의 셀(글자 그대로)·셀 서식, 파일 이름, 그때 저장된 작업공간. */
async function capture(page) {
  await page.click("#copy-erp");
  await page.waitForFunction(() => /복사했어요/.test(document.querySelector("#copy-erp").textContent));
  const tsv = await page.evaluate(() => navigator.clipboard.readText());
  const [download] = await Promise.all([page.waitForEvent("download"), page.click("#dl-erp")]);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(fs.readFileSync(await download.path()));     // 브라우저용 ExcelJS 묶음이라 파일 경로 대신 내용을 넘긴다
  const sheet = wb.worksheets[0];
  const cells = [];
  sheet.eachRow({ includeEmpty: true }, (row) => {
    const out = [];
    for (let c = 1; c <= sheet.columnCount; c++) { const v = row.getCell(c).value; out.push(v == null ? "" : v); }
    cells.push(out);
  });
  await page.waitForFunction(() => !document.querySelector("#dl-erp").disabled);
  // 저장은 0.3초 모았다가 한다: 지금 화면의 글이 저장될 때까지 기다린 뒤 작업공간을 읽는다
  await page.waitForTimeout(500);
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("ordernote.workspace.v1") || "{}").session?.ordersText === document.querySelector("#orders").value);
  const workspace = JSON.parse(await page.evaluate(() => localStorage.getItem("ordernote.workspace.v1")));
  return {
    // 파일 이름은 화면이 링크에 붙인 이름을 본다(헤드리스 크로미움은 한글 이름을 "download" 로 알려 준다)
    tsv, file: await page.evaluate(() => window.__downloadNames.pop()), sheets: wb.worksheets.map((w) => w.name), cells,
    textColumns: [1, 3, 10].map((c) => sheet.getColumn(c).numFmt || ""), headerBold: !!sheet.getRow(1).font?.bold, workspace,
  };
}

test("이카운트 업로드 엑셀과 붙여넣기용 복사의 결과가 옮기기 전과 같다", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "ko-KR", acceptDownloads: true });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await context.addInitScript(() => {
    window.__downloadNames = [];
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { if (this.download) window.__downloadNames.push(this.download); return click.call(this); };
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(base);
  await visible(page, "#view-onboard");
  await page.fill("#ob-name", "테스트유통");
  await page.click("#ob-sample");
  await visible(page, "#results");
  // 날짜에 따라 달라지지 않게: 납품일을 고정하고, 주문은 기본 형식 샘플(input/orders.txt)로 바꾼다.
  // 같은 거래처에 납품일이 다른 줄이 섞이는 경우('모레')도 보려고 주문을 하나 덧붙인다.
  await setValue(page, "#delivery-date", "2026-10-18");
  await page.fill("#orders", fs.readFileSync(path.join(ROOT, "input/orders.txt"), "utf8") + EXTRA_ORDER);
  await page.click("#run");
  await page.waitForFunction(() => /다 읽었어요/.test(document.querySelector("#progress").textContent));
  assert.equal(await page.textContent("#k-orders"), "21건");
  const got = { A: await capture(page) };

  // B: 출하창고 · 거래처코드 두 곳 · 이카운트 품목코드 한 개 · 직접 고른 줄 하나
  await page.click('#nav button[data-view="settings"]');
  await setValue(page, "#s-warehouse", "100");
  await page.click('#nav button[data-view="clients"]');
  const erpInputs = page.locator('#view-clients input[data-f="erp"]');
  await erpInputs.nth(0).fill("C-0001"); await erpInputs.nth(0).dispatchEvent("change");
  await erpInputs.nth(1).fill("00123"); await erpInputs.nth(1).dispatchEvent("change");
  await page.click('#nav button[data-view="items"]');
  const itemErp = page.locator('#view-items input[data-f="ERP코드"]').first();
  await itemErp.fill("E-V001"); await itemErp.dispatchEvent("change");
  await page.click('#nav button[data-view="inbox"]');
  await visible(page, "#results");
  await page.click("#run");
  await page.waitForFunction(() => /다 읽었어요/.test(document.querySelector("#progress").textContent));
  await page.click('[role="tab"][data-tab="queue"]');
  await page.locator("[data-resolve]").first().click();
  await visible(page, "#resolve-dialog");
  const cand = page.locator("#rd-cands [data-code]").first();
  if (await cand.count()) await cand.click();
  else { await page.fill("#rd-search", "대파"); await page.locator("#rd-list [data-code]").first().click(); }
  if (!(await page.inputValue("#rd-qty"))) await page.fill("#rd-qty", "3");
  if (await page.isVisible("#rd-same")) await page.uncheck("#rd-same");
  const pendingBefore = await page.textContent("#k-pending");
  await page.click("#rd-ok");
  await page.waitForFunction((before) => document.querySelector("#k-pending").textContent !== before, pendingBefore);
  if (await page.isVisible("#resolve-dialog")) await page.click("#rd-cancel");
  got.B = await capture(page);
  assert.deepEqual(errors, []);
  await context.close();

  if (UPDATE) {
    fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
    fs.writeFileSync(GOLDEN, JSON.stringify({
      설명: "옮기기 전의 web/app.js(ecountRows)가 낸 이카운트 업로드 엑셀·붙여넣기용 복사 결과. tests/e2e/erp-excel.e2e.mjs 가 만들고 대조한다. 손으로 고치지 않는다.",
      ...got,
    }, null, 1) + "\n");
    return;
  }
  const want = JSON.parse(fs.readFileSync(GOLDEN, "utf8"));
  for (const k of ["A", "B"]) {
    assert.equal(got[k].tsv, want[k].tsv, `${k}: 붙여넣기용 복사`);
    assert.deepEqual(got[k].cells, want[k].cells, `${k}: 엑셀의 셀`);
    assert.deepEqual([got[k].file, got[k].sheets, got[k].textColumns, got[k].headerBold], [want[k].file, want[k].sheets, want[k].textColumns, want[k].headerBold], `${k}: 파일 이름·시트·서식`);
  }
  // B 가 정말 여러 경우를 담고 있는지(정답 파일이 비어 있거나 한쪽으로 쏠리지 않았는지)
  const rows = want.B.cells.slice(1);
  assert.ok(rows.some((r) => r[2] === "C-0001") && rows.some((r) => r[2] === "00123") && rows.some((r) => r[2] === "" && /거래처코드 없음/.test(r[18])), "거래처코드가 있는 줄과 없는 줄");
  assert.ok(rows.every((r) => r[5] === "100" && r[6] === "11"), "출하창고·거래유형");
  assert.ok(rows.some((r) => r[9] === "E-V001") && rows.some((r) => /직접 고름/.test(r[18])), "이카운트 품목코드·직접 고른 줄");
  assert.ok(new Set(rows.map((r) => r[0])).size >= 2, "납품일이 다른 줄이 섞여 있다");
});
