// 이카운트에 직접 입력(4단계) 화면 통합 테스트: node --test tests/e2e/ecount.e2e.mjs
// 화면 → 서버 함수(ecount) → 진짜 PostgreSQL + 진짜 마이그레이션 → 가짜 이카운트 서버. 실제 Supabase·이카운트에는 접속하지 않는다.
//   - Deno 가 있으면(DENO_BIN) 서버 함수의 index.ts 를 진짜로 띄운다. 없으면 함수의 알맹이(ecount-core.mjs)를 가짜 Supabase 안에서 그대로 돌린다.
//   - 가짜 이카운트 서버의 응답 모양은 가정이다(tests/lib/fake-ecount.mjs 머리말).
// 확인하는 것
//   - 연결(대표만): 저장 → 연결 시험(로그인까지만) → 화면 위에 "테스트 서버"가 계속 보인다. 인증키는 화면에 다시 나오지 않는다
//   - 확정한 뒤에만 "이카운트로 보내기"가 보인다 → 미리보기(거래처·줄 수, 이카운트 코드가 없어 빠지는 것) → 보내기 → 거래처별 전표번호
//   - 다시 누르면 이미 보낸 것은 나가지 않는다. 코드를 채워 넣으면 늘어난 줄만 나간다
//   - 일부 실패: 실패 사유가 보이고, 실패한 거래처만 엑셀로 내려받을 수 있고, 다시 보내면 실패한 것만 나간다
//   - 응답 없음: "보냈는지 알 수 없음" — 다시 눌러도 보내지 않는다. 사람이 "전표 없음"을 확인한 뒤에만 다시 나간다
//   - 오류가 이어지면 멈추고 알린다. 기록 탭의 전송 이력. 직원 화면. 연결 지우기
//   - 브라우저는 이카운트를 직접 부르지 않는다. 인증키·SESSION_ID 가 브라우저로 간 응답·화면·브라우저 저장소 어디에도 없다
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { startFakeSupabase } from "./fake-supabase.mjs";
import { ROOT } from "../lib/pg.mjs";
import { FAKE_ACCOUNT, startFakeEcount } from "../lib/fake-ecount.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const sb = await startFakeSupabase();
const fake = await startFakeEcount();
const browser = await chromium.launch();
const SECRET = "test-secret-not-real-0123456789abcdef";
// 서버 함수의 환경변수: 가짜 이카운트 서버만 부른다. 호출 간격은 테스트가 오래 걸리지 않게 줄인다(간격 자체는 tests/ecount-*.test.mjs 가 본다)
const ECOUNT_ENV = { ORDERNOTE_ECOUNT_SECRET: SECRET, ORDERNOTE_ECOUNT_TEST_BASE_URL: fake.url, ORDERNOTE_ECOUNT_SAVE_GAP_S: "0", ORDERNOTE_ECOUNT_LOGIN_GAP_S: "0", ORDERNOTE_ECOUNT_TIMEOUT_MS: "1500" };
Object.assign(sb.ecount.env, ECOUNT_ENV);

// 서버 함수를 진짜 Deno 로 띄운다(있을 때만)
const deno = await (async () => {
  const bin = process.env.DENO_BIN || "deno";
  if (spawnSync(bin, ["--version"]).status !== 0) return null;
  const proxy = {};
  for (const k of Object.keys(process.env)) if (/^(https?_proxy|ssl_cert_file|deno_cert|deno_tls_ca_store|node_extra_ca_certs)$/i.test(k)) proxy[k] = process.env[k];
  const port = 24000 + (process.pid % 2000);
  const child = spawn(bin, ["serve", "--quiet", "--allow-net", "--allow-env", "--allow-read", "--port", String(port), "index.ts"], {
    cwd: path.join(ROOT, "supabase/functions/ecount"), stdio: ["ignore", "inherit", "ignore"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DENO_DIR: process.env.DENO_DIR || "", DENO_NO_UPDATE_CHECK: "1", ...proxy, NO_PROXY: "127.0.0.1,localhost", ...sb.functionEnv(ECOUNT_ENV) },
  });
  for (let i = 0; i < 300; i++) {
    try { await fetch(`http://127.0.0.1:${port}/`, { method: "OPTIONS" }); sb.setEcountUrl(`http://127.0.0.1:${port}`); return child; }
    catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  child.kill();
  throw new Error("서버 함수 ecount(Deno)가 뜨지 않았습니다");
})();
test.after(async () => { deno?.kill(); await browser.close(); await fake.stop(); await sb.stop(); });

const admin = (sql, vars) => sb.db.admin(sql, vars);
const visible = (page, sel) => page.waitForSelector(sel, { state: "visible", timeout: 15000 });
const hidden = (page, sel) => page.waitForSelector(sel, { state: "hidden", timeout: 15000 });
const waitText = (page, sel, re) => page.waitForFunction(([s, src]) => new RegExp(src).test(document.querySelector(s).textContent), [sel, re.source], { timeout: 20000 });
const text = (page, sel) => page.textContent(sel).then((t) => t.replace(/\s+/g, " ").trim());
const rowsOf = (page) => page.locator("#ec-body tbody tr").evaluateAll((trs) => trs.map((tr) => [tr.children[0].textContent.trim(), tr.dataset.status, tr.children[2].textContent.replace(/\s+/g, " ").trim()]));
async function until(what, fn, ms = 20000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`기다리다 포기: ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
const setField = async (page, sel, value) => { await page.fill(sel, value); await page.dispatchEvent(sel, "change"); };
const pad = (n) => String(n).padStart(2, "0");
const now = new Date();
const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
const order = (client, hhmm, body) => `[${client}] [${stamp} ${hhmm}]\n${body}\n---\n`;
const ORDERS = order("가람식당", "20:12", "대파 2단, 양파 1망") + order("모퉁이국밥", "20:25", "대파 3단") + order("온달고깃집", "20:40", "대파 5단");

const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "ko-KR", acceptDownloads: true });
await context.addInitScript(() => {
  window.__downloadNames = [];
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () { if (this.download) window.__downloadNames.push(this.download); return click.call(this); };
});
const pc = await context.newPage();
const errors = [];
pc.on("pageerror", (e) => errors.push(e.message));
pc.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|net::ERR_/.test(m.text())) errors.push(m.text()); });
const requests = [];
pc.on("request", (r) => requests.push(r.url()));
const bodies = [];                 // 브라우저가 받은 응답(함수·RPC)의 본문
pc.on("response", async (r) => { if (/\/functions\/v1\/ecount|\/rest\/v1\/rpc\/ecount_/.test(r.url())) { try { bodies.push(await r.text()); } catch { /* 닫힌 응답 */ } } });

/** 읽고 → 확정하고 → 저장이 서버에 올라갈 때까지 기다린다. */
async function readAndConfirm() {
  await pc.click("#run");
  await waitText(pc, "#progress", /다 읽었어요/);
  await pc.click("#confirm-day");
  await waitText(pc, "#progress", /확정했어요/);
}
async function openPreview() {
  await pc.click('#nav button[data-view="inbox"]');
  await visible(pc, "#ecount-send");
  await pc.click("#ecount-send");
  await visible(pc, "#ecount-dialog");
  await pc.waitForFunction(() => !document.querySelector("#ec-go").hidden && document.querySelector("#ec-progress").textContent === "" && document.querySelector("#ec-summary"));
}
async function sendNow() {
  await pc.click("#ec-go");
  await visible(pc, "#ec-result-summary");
}
const closeDialog = async () => { await pc.click("#ec-close"); await hidden(pc, "#ecount-dialog"); };

test("준비: 가입 → 유통사 → 기본 사전 → 주문 붙여넣기. 연결하기 전에는 이카운트 버튼도 표시도 없다", async () => {
  await pc.goto(sb.url);
  await visible(pc, "#view-auth");
  if (await pc.isVisible("#auth-to-signup")) await pc.click("#auth-to-signup");
  await pc.fill("#auth-name", "김대표"); await pc.fill("#auth-email", "owner@ecount.test"); await pc.fill("#auth-pw", "password-1234");
  await pc.check("#auth-agree"); await pc.click("#auth-submit");
  await visible(pc, "#view-org");
  await pc.fill("#org-name", "새벽들유통"); await pc.click("#org-create");
  await visible(pc, "#view-onboard");
  await pc.click("#ob-default");
  await visible(pc, "#view-inbox");
  await pc.fill("#orders", ORDERS);
  await readAndConfirm();
  assert.equal(await pc.textContent("#k-orders"), "3건");
  assert.equal(await pc.isVisible("#ecount-send"), false, "연결하기 전에는 보내기 버튼이 없다");
  assert.equal(await pc.isVisible("#ecount-env"), false);
  assert.equal(await pc.isVisible("#dl-erp"), true, "엑셀 방식은 그대로 있다");
});

test("연결(대표): 저장 → 연결 시험은 로그인까지만. 화면 위에 '테스트 서버'가 계속 보이고, 인증키는 화면에 남지 않는다", async () => {
  await pc.click('#nav button[data-view="settings"]');
  await visible(pc, "#ecount-owner");
  await waitText(pc, "#ecount-status", /아직 연결하지 않았습니다/);
  assert.equal(await pc.isChecked('input[name="ecount-env"][value="test"]'), true, "기본은 테스트 서버");
  await setField(pc, "#s-warehouse", "100");
  await pc.fill("#ecount-com", FAKE_ACCOUNT.comCode); await pc.fill("#ecount-user", FAKE_ACCOUNT.userId); await pc.fill("#ecount-key", FAKE_ACCOUNT.apiKey);
  await pc.click("#ecount-save");
  await waitText(pc, "#ecount-status", /연결됨 · 테스트 서버 · 인증키 등록됨\(끝 네 글자 ab12\)/);
  assert.equal(await pc.inputValue("#ecount-key"), "", "넣은 인증키는 저장한 뒤 화면에서 지운다");
  await visible(pc, "#ecount-env");
  assert.equal(await text(pc, "#ecount-env"), "이카운트: 테스트 서버");
  assert.deepEqual(fake.counts(), { zone: 0, login: 0, save: 0 });
  await pc.click("#ecount-test");
  await waitText(pc, "#ecount-msg", /연결됩니다\. 로그인에 성공했습니다\(전표는 만들지 않았습니다\)/);
  await waitText(pc, "#ecount-status", /마지막 연결 시험 성공/);
  assert.deepEqual([fake.counts(), fake.slips.length], [{ zone: 1, login: 1, save: 0 }, 0]);
  await pc.click("#ecount-test");
  await waitText(pc, "#ecount-msg", /조금 전의 로그인 결과를 다시 썼습니다/);
  assert.equal(fake.counts().login, 1, "로그인 결과를 다시 쓴다");
  // 실서버는 한 번 더 눌러야 저장된다 — 여기서는 누르지 않고 되돌린다
  await pc.check('input[name="ecount-env"][value="prod"]');
  await pc.click("#ecount-save");
  await waitText(pc, "#ecount-save", /실제 장부에 전표가 생깁니다 — 한 번 더/);
  assert.equal(admin("select env from public.ecount_connections"), "test", "한 번 누른 것으로는 실서버로 바뀌지 않는다");
  await pc.check('input[name="ecount-env"][value="test"]');
  // 다른 화면에서도 '테스트 서버' 표시가 보인다
  for (const v of ["items", "clients", "history", "inbox"]) { await pc.click(`#nav button[data-view="${v}"]`); assert.equal(await pc.isVisible("#ecount-env"), true, v); }
});

test("미리보기: 보낼 거래처·줄 수와, 이카운트 코드가 없어 빠지는 거래처·품목을 보여 준다. 미리보기만으로는 아무것도 나가지 않는다", async () => {
  // 거래처코드 둘(온달고깃집은 없음), 이카운트 품목코드는 대파만(양파는 없음)
  await pc.click('#nav button[data-view="clients"]');
  await setField(pc, '#clients-table tr[data-name="가람식당"] input[data-f="erp"]', "C-0001");
  await setField(pc, '#clients-table tr[data-name="모퉁이국밥"] input[data-f="erp"]', "00123");
  await pc.click('#nav button[data-view="items"]');
  await setField(pc, '#items-table tr[data-code="V001"] input[data-f="ERP코드"]', "E-V001");
  await openPreview();
  assert.equal(await text(pc, "#ec-env"), "테스트 서버");
  assert.match(await text(pc, "#ec-summary"), /보낼 거래처 2곳 · 줄 2개 · 이카운트 코드가 없어 빠지는 줄 2개/);
  assert.deepEqual((await rowsOf(pc)).map((r) => [r[0], r[1]]), [["가람식당", "new"], ["모퉁이국밥", "new"]]);
  const ex = await text(pc, "#ec-excluded");
  assert.match(ex, /이카운트 거래처코드가 없는 거래처 1곳 — 온달고깃집 \(1줄\)/);
  assert.match(ex, /이카운트 품목코드가 없는 품목 1줄 — 가람식당: 양파 1/);
  assert.match(await text(pc, "#ec-go"), /보내기 \(2곳 · 2줄\)/);
  assert.deepEqual([fake.counts().save, fake.slips.length, admin("select count(*) from public.ecount_slips")], [0, 0, "0"]);
  await closeDialog();
});

test("보내기: 거래처별 전표번호가 보이고 이카운트에 전표가 만들어진다. 기록 탭에 전송 이력이 남는다", async () => {
  await openPreview();
  await sendNow();
  assert.match(await text(pc, "#ec-result-summary"), /^보냄 2곳$/);
  const rows = await rowsOf(pc);
  assert.deepEqual(rows.map((r) => [r[0], r[1]]), [["가람식당", "sent"], ["모퉁이국밥", "sent"]]);
  assert.match(rows[0][2], new RegExp(`전표번호 ${fake.slips[0].no}`));
  assert.deepEqual(fake.slips.map((s) => [s.cust, s.wh, s.lines.map((l) => `${l.prod} ${l.qty}`).join(",")]), [["C-0001", "100", "E-V001 2"], ["00123", "100", "E-V001 3"]]);
  assert.equal(await pc.isVisible("#ec-excel"), false, "실패가 없으면 엑셀 버튼은 없다");
  await closeDialog();
  await pc.click('#nav button[data-view="history"]');
  await visible(pc, "#ecount-history");
  const hist = await text(pc, "#ecount-history-list");
  assert.match(hist, /김대표\s*테스트 서버\s*보냄 2건\(2줄\)/);
  assert.ok(hist.includes(`전표 ${fake.slips[0].no}`) && hist.includes(`전표 ${fake.slips[1].no}`), hist);
});

test("다시 누르면 이미 보낸 것은 나가지 않는다. 이카운트 코드를 채워 넣으면 늘어난 줄만 나간다", async () => {
  await openPreview();
  assert.deepEqual((await rowsOf(pc)).map((r) => [r[0], r[1]]), [["가람식당", "sent"], ["모퉁이국밥", "sent"]]);
  assert.match(await text(pc, "#ec-summary"), /보낼 거래처 0곳 · 줄 0개 · 이미 보낸 거래처 2곳/);
  assert.equal(await pc.isDisabled("#ec-go"), true);
  assert.match(await text(pc, "#ec-go"), /보낼 것이 없습니다/);
  await closeDialog();
  assert.equal(fake.slips.length, 2);
  // 양파에 이카운트 코드를 넣는다 → 가람식당의 양파 줄만 새 전표로 나간다
  await pc.click('#nav button[data-view="items"]');
  await setField(pc, '#items-table tr[data-code="V003"] input[data-f="ERP코드"]', "E-V003");
  await openPreview();
  const rows = await rowsOf(pc);
  assert.deepEqual(rows.map((r) => [r[0], r[1]]), [["가람식당", "added"], ["모퉁이국밥", "sent"]]);
  assert.match(rows[0][2], /늘어난 줄만 보냄 1줄 \(전체 2줄 중 나머지는 이미 보냄\)/);
  await sendNow();
  assert.deepEqual([fake.slips.length, fake.slips[2].cust, fake.slips[2].lines], [3, "C-0001", [{ prod: "E-V003", qty: "1", remarks: "양파 1망" }]]);
  await closeDialog();
});

test("일부 실패: 실패 사유가 보이고, 실패한 거래처만 엑셀로 받을 수 있고, 다시 보내면 실패한 것만 나간다", async () => {
  await pc.click('#nav button[data-view="clients"]');
  await setField(pc, '#clients-table tr[data-name="온달고깃집"] input[data-f="erp"]', "NOPE-1");      // 이카운트에 없는 거래처코드
  // 가람식당에 추가 주문이 들어왔다 → 다시 읽고 다시 확정
  await pc.click('#nav button[data-view="inbox"]');
  await pc.fill("#orders", ORDERS + order("가람식당", "22:30", "대파 4단 추가요"));
  await pc.click("#run");
  await waitText(pc, "#progress", /다 읽었어요/);
  // 다시 확정하기 전: 확정한 뒤에 들어온 줄은 보내지 않는다(확정한 것만 보낸다)
  await openPreview();
  assert.match(await text(pc, "#ec-summary"), /확정한 뒤에 들어온 줄 1개\(다시 확정하면 보냄\)/);
  assert.match(await text(pc, "#ec-excluded"), /확정한 뒤에 들어온 줄 1개 — 가람식당: 대파 4/);
  assert.deepEqual((await rowsOf(pc)).map((r) => [r[0], r[1]]), [["가람식당", "sent"], ["모퉁이국밥", "sent"], ["온달고깃집", "new"]]);
  await closeDialog();
  await readAndConfirm();
  fake.mode.save = "partial";
  await openPreview();
  assert.deepEqual((await rowsOf(pc)).map((r) => [r[0], r[1]]), [["가람식당", "added"], ["모퉁이국밥", "sent"], ["온달고깃집", "new"]]);
  await sendNow();
  assert.match(await text(pc, "#ec-result-summary"), /보냄 1곳 · 실패 1곳/);
  const rows = await rowsOf(pc);
  assert.deepEqual(rows.map((r) => [r[0], r[1]]), [["가람식당", "sent"], ["온달고깃집", "failed"]]);
  assert.match(rows[1][2], /실패 이카운트가 거절함 — 거래처코드\(NOPE-1\)가 존재하지 않습니다/);
  // 실패한 거래처만 엑셀로
  await visible(pc, "#ec-excel");
  const [download] = await Promise.all([pc.waitForEvent("download"), pc.click("#ec-excel")]);
  assert.ok(await download.path());
  assert.match(await pc.evaluate(() => window.__downloadNames.pop()), /^이카운트_판매입력_\d{8}_실패분\.xlsx$/);
  await pc.waitForFunction(() => !document.querySelector("#ec-excel").disabled);
  await closeDialog();
  const n = fake.slips.length;
  // 이카운트에 그 거래처를 등록한 뒤 다시 보낸다: 실패했던 것만 나간다
  fake.state.customers.add("NOPE-1");
  fake.mode.save = "ok";
  await openPreview();
  assert.deepEqual((await rowsOf(pc)).map((r) => [r[0], r[1]]), [["가람식당", "sent"], ["모퉁이국밥", "sent"], ["온달고깃집", "new"]]);
  await sendNow();
  assert.deepEqual([fake.slips.length, fake.slips[n].cust, fake.slips.filter((s) => s.cust === "C-0001").length], [n + 1, "NOPE-1", 3]);
  await closeDialog();
});

test("응답 없음: '보냈는지 알 수 없음'으로 보이고, 다시 눌러도 보내지 않는다. 사람이 '전표 없음'을 확인한 뒤에만 다시 나간다", async () => {
  await pc.fill("#orders", ORDERS + order("가람식당", "22:30", "대파 4단 추가요") + order("모퉁이국밥", "23:10", "대파 7단 추가"));
  await readAndConfirm();
  fake.mode.save = "hang";
  const saves = fake.counts().save, n = fake.slips.length;
  await openPreview();
  await sendNow();
  assert.match(await text(pc, "#ec-result-summary"), /보냄 0곳 · 보냈는지 알 수 없음 1곳/);
  const rows = await rowsOf(pc);
  assert.deepEqual(rows.map((r) => [r[0], r[1]]), [["모퉁이국밥", "unknown"]]);
  assert.match(rows[0][2], /보냈는지 알 수 없음 응답 없음 — 다시 보내지 않습니다/);
  assert.equal(fake.counts().save - saves, 1, "한 번만 불렀다");
  await closeDialog();
  fake.mode.save = "ok";
  // 다시 눌러도 보내지 않는다
  await openPreview();
  const again = await rowsOf(pc);
  assert.deepEqual(again.map((r) => [r[0], r[1]]), [["가람식당", "sent"], ["모퉁이국밥", "sent"], ["온달고깃집", "sent"]]);
  assert.match(again[1][2], /보냈는지 알 수 없는 전표 1건 — 이카운트에서 확인/);
  assert.equal(await pc.isDisabled("#ec-go"), true);
  await closeDialog();
  assert.deepEqual([fake.counts().save - saves, fake.slips.length], [1, n]);
  await visible(pc, "#ecount-env");
  // 기록 탭에서 "전표 없음"을 누른다 → 그 줄이 다시 나갈 수 있게 된다
  await pc.click('#nav button[data-view="history"]');
  await visible(pc, '#ecount-history-list [data-ec-resolve] button[data-exists="0"]');
  await pc.click('#ecount-history-list [data-ec-resolve] button[data-exists="0"]');
  await waitText(pc, "#ecount-history-list", /전표 없음으로 확인\(김대표\)/);
  await openPreview();
  assert.deepEqual((await rowsOf(pc)).map((r) => [r[0], r[1]]), [["가람식당", "sent"], ["모퉁이국밥", "added"], ["온달고깃집", "sent"]]);
  await sendNow();
  assert.deepEqual([fake.slips.length, fake.slips[n].lines], [n + 1, [{ prod: "E-V001", qty: "7", remarks: "대파 7단" }]]);
  await closeDialog();
});

test("오류가 이어지면 멈추고 알린다. 사람이 '다시 켜기'를 눌러야 다시 보낼 수 있다", async () => {
  fake.mode.save = "error";
  const saves = fake.counts().save;
  for (let i = 1; i <= 3; i++) {
    await pc.fill("#orders", ORDERS + order("가람식당", "22:30", "대파 4단 추가요") + order("모퉁이국밥", "23:10", "대파 7단 추가") + order("온달고깃집", "23:30", `대파 ${10 + i}단`));
    await readAndConfirm();
    await openPreview();
    if (i === 1) assert.deepEqual((await rowsOf(pc)).filter((r) => r[1] !== "sent").map((r) => [r[0], r[1]]), [["온달고깃집", "added"]]);
    await sendNow();
    assert.match((await rowsOf(pc))[0][2], /실패 이카운트가 거절함 — 처리 중 오류가 발생했습니다/);
    if (i === 3) assert.match(await text(pc, "#ec-stop"), /이카운트 오류가 3번 이어져 멈췄습니다/);
    else assert.equal(await pc.isVisible("#ec-stop"), false);
    await closeDialog();
  }
  assert.equal(fake.counts().save - saves, 3);
  fake.mode.save = "ok";
  // 멈춘 동안: 미리보기에 멈췄다고 나오고 보내기를 누를 수 없다. 이카운트를 부르지 않는다
  await openPreview();
  await visible(pc, "#ec-halted");
  assert.equal(await pc.isDisabled("#ec-go"), true);
  assert.equal(fake.counts().save - saves, 3);
  await pc.click("#ec-halted [data-ec-resume]");
  await pc.waitForFunction(() => !document.querySelector("#ec-halted") && !document.querySelector("#ec-go").disabled);
  await sendNow();
  assert.deepEqual((await rowsOf(pc)).map((r) => [r[0], r[1]]), [["온달고깃집", "sent"]]);
  assert.equal(fake.counts().save - saves, 4);
  await closeDialog();
});

test("줄이 많아 나눠 보낼 때: 저장 호출 한 번에 들어가는 만큼씩 묶어, 호출 간격을 기다렸다가 이어서 보낸다", async () => {
  // 화면의 "한 번에 300줄"을 1줄로 바꿔서(이 테스트에서만) 묶음이 둘로 나뉘게 한다
  const rewrite = async (route) => {
    const res = await route.fetch();
    const body = (await res.text()).replace("const MAX_SEND_LINES = 300;", "const MAX_SEND_LINES = 1;");
    assert.ok(body.includes("const MAX_SEND_LINES = 1;"));
    await route.fulfill({ response: res, body });
  };
  await pc.route("**/web/ecount-ui.js", rewrite);
  await pc.reload();
  await visible(pc, "#results");
  await pc.fill("#orders", ORDERS + order("가람식당", "22:30", "대파 4단 추가요") + order("모퉁이국밥", "23:10", "대파 7단 추가") + order("온달고깃집", "23:30", "대파 13단")
    + order("가람식당", "23:40", "양파 3망") + order("모퉁이국밥", "23:45", "대파 9단"));
  await readAndConfirm();
  if (!deno) sb.ecount.env.ORDERNOTE_ECOUNT_SAVE_GAP_S = "2";       // (Deno 로 띄운 함수는 환경변수가 시작할 때 정해져 간격 0 그대로다)
  const saves = fake.counts().save, n = fake.slips.length;
  await openPreview();
  assert.deepEqual((await rowsOf(pc)).filter((r) => r[1] !== "sent").map((r) => [r[0], r[1]]), [["가람식당", "added"], ["모퉁이국밥", "added"]]);
  await pc.click("#ec-go");
  if (!deno) await waitText(pc, "#ec-progress", /2\/2 묶음 이카운트 호출 간격 때문에 \d+초 기다리는 중/);
  await visible(pc, "#ec-result-summary");
  assert.match(await text(pc, "#ec-result-summary"), /^보냄 2곳$/);
  const calls = fake.calls.filter((c) => c.kind === "save").slice(-2);
  assert.deepEqual([fake.counts().save - saves, fake.slips.length - n, calls.map((c) => c.body.SaleList.length)], [2, 2, [1, 1]], "저장 호출 두 번에 한 전표씩");
  if (!deno) assert.ok(calls[1].at - calls[0].at >= 1900, `두 호출 사이에 간격을 지켰다: ${calls[1].at - calls[0].at}ms`);
  await closeDialog();
  sb.ecount.env.ORDERNOTE_ECOUNT_SAVE_GAP_S = "0";
  await pc.unroute("**/web/ecount-ui.js", rewrite);
  await pc.reload();
  await visible(pc, "#ecount-send");
});

test("직원: 연결 설정은 보이지 않고(대표만), 편집 중이 아니면 보내기 버튼이 없다. '테스트 서버' 표시는 보인다", async () => {
  const owner = admin("select id from auth.users where email = 'owner@ecount.test'");
  const code = sb.db.rpc(owner, "create_invite").code;
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "ko-KR" });
  const pc2 = await ctx2.newPage();
  const errors2 = [];
  pc2.on("pageerror", (e) => errors2.push(e.message));
  await pc2.goto(`${sb.url}/?invite=${code}`);
  await visible(pc2, "#view-auth");
  if (await pc2.isVisible("#auth-to-signup")) await pc2.click("#auth-to-signup");
  await pc2.fill("#auth-name", "이담당"); await pc2.fill("#auth-email", "staff@ecount.test"); await pc2.fill("#auth-pw", "password-5678");
  await pc2.check("#auth-agree"); await pc2.click("#auth-submit");
  await visible(pc2, "#view-org");
  await pc2.click("#org-join");
  await visible(pc2, "#view-inbox");
  await visible(pc2, "#ecount-env");
  await visible(pc2, "#lock-banner");                    // 대표가 편집 중 → 읽기 전용
  await visible(pc2, "#results");
  assert.equal(await pc2.isVisible("#ecount-send"), false, "편집 중인 사람만 보낸다");
  await pc2.click('#nav button[data-view="settings"]');
  await visible(pc2, "#ecount-card");
  await waitText(pc2, "#ecount-status", /^연결됨 · 테스트 서버/);
  assert.equal(await pc2.isVisible("#ecount-owner"), false, "연결 설정은 대표만");
  assert.ok(!(await text(pc2, "#ecount-status")).includes("ab12"), "직원에게는 키 끝자리도 보이지 않는다");
  await pc2.click('#nav button[data-view="history"]');
  await visible(pc2, "#ecount-history");
  assert.deepEqual(errors2, []);
  await ctx2.close();
});

test("브라우저는 이카운트를 직접 부르지 않는다. 인증키·SESSION_ID 는 브라우저가 받은 응답·화면·브라우저 저장소 어디에도 없다", async () => {
  const fakeHost = new URL(fake.url).host;
  assert.deepEqual(requests.filter((u) => /ecount\.com|\/OAPI\//.test(u) || new URL(u).host === fakeHost), [], "이카운트(가짜 서버 포함)로 가는 요청이 브라우저에서 나가지 않았다");
  assert.ok(requests.some((u) => /\/functions\/v1\/ecount$/.test(u)));
  const sessions = [...new Set(fake.calls.filter((c) => c.kind === "save").map((c) => c.query.SESSION_ID))];
  assert.ok(sessions.length >= 1 && bodies.length > 20 && sb.ecount.responses.length > 10);
  const page = await pc.evaluate(() => document.documentElement.outerHTML + JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + [...document.querySelectorAll("input")].map((i) => i.value).join("\n"));
  const dump = ["ecount_connections", "ecount_slips", "ecount_calls", "workspaces", "sessions"].map((t) => admin(`select coalesce(json_agg(x), '[]')::text from public.${t} x`)).join("\n");
  const haystacks = { "브라우저가 받은 응답": bodies.join("\n"), "함수가 내보낸 응답": sb.ecount.responses.join("\n"), 화면과저장소: page, DB: dump, 함수로그: sb.ecount.logs.join("\n") };
  for (const [where, hay] of Object.entries(haystacks)) for (const s of [FAKE_ACCOUNT.apiKey, SECRET, ...sessions]) assert.ok(!hay.includes(s), `${where}에 인증 정보가 있다`);
  assert.ok(!/FAKE-SESSION|SESSION_ID|key_cipher|session_cipher/.test(haystacks["브라우저가 받은 응답"] + haystacks["함수가 내보낸 응답"] + page));
  assert.match(admin("select key_cipher from public.ecount_secrets"), /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, "DB 에는 암호문만 있다");
});

test("연결 지우기(대표): 저장된 인증키도 지워지고, '테스트 서버' 표시와 보내기 버튼이 사라진다. 엑셀 방식은 그대로", async () => {
  await pc.click('#nav button[data-view="settings"]');
  await visible(pc, "#ecount-disconnect");
  await pc.click("#ecount-disconnect");
  await waitText(pc, "#ecount-disconnect", /저장된 인증키도 지워집니다 — 한 번 더/);
  assert.equal(admin("select count(*) from public.ecount_secrets"), "1", "한 번 누른 것으로는 지워지지 않는다");
  await pc.click("#ecount-disconnect");
  await waitText(pc, "#ecount-msg", /연결을 지웠습니다\. 저장된 인증키도 지웠습니다/);
  assert.deepEqual([admin("select count(*) from public.ecount_connections"), admin("select count(*) from public.ecount_secrets")], ["0", "0"]);
  await hidden(pc, "#ecount-env");
  await pc.click('#nav button[data-view="inbox"]');
  await visible(pc, "#results");
  assert.equal(await pc.isVisible("#ecount-send"), false);
  assert.equal(await pc.isVisible("#dl-erp"), true);
  assert.ok(Number(admin("select count(*) from public.ecount_slips")) >= 6, "전송 이력은 남는다");
  assert.deepEqual(errors, []);
});
