// 확인서를 알림톡으로 보내기(5단계) 화면 통합 테스트: node --test tests/e2e/notify.e2e.mjs
// 화면 → 서버 함수(notify) → 진짜 PostgreSQL + 진짜 마이그레이션 → 가짜 발송 서버. 실제 Supabase·솔라피에는 접속하지 않고, 어디로도 메시지를 보내지 않는다.
//   - Deno 가 있으면(DENO_BIN) 서버 함수의 index.ts 를 진짜로 띄운다. 없으면 함수의 알맹이(notify-core.mjs)를 가짜 Supabase 안에서 그대로 돌린다.
//   - 가짜 발송 서버의 응답 모양은 가정이다(tests/lib/fake-solapi.mjs 머리말). 번호는 전부 한눈에 가짜인 값(010-0000-000N)이다.
// 확인하는 것
//   - 거래처 휴대폰 번호: 형식이 틀리면 저장하지 않는다. 숫자만 저장된다
//   - 연결(대표만): 저장 → 시험 발송(한 번 더 눌러야 나간다, "실제로 1건이 발송되고 요금이 나갑니다"). 키는 화면에 다시 나오지 않는다
//   - 확정한 뒤에만 "확인서 알림톡 보내기"가 보인다 → 미리보기(거래처별 글, 번호가 없어 빠지는 거래처, 예상 요금) → 보내기 → 거래처별 결과
//   - 발송 성공("접수됨 — 도착 미확인") · 일부 실패 · 잔액 부족 · 응답 없음이 화면에 구분되어 보인다
//   - 다시 누르면 이미 보낸 것은 나가지 않는다. 확정 뒤 늘어난 줄은 "추가분만". 실패한 거래처는 "복사해서 직접 보내기"로 바로 간다
//   - 응답 없음: "보냈는지 알 수 없음" — 다시 눌러도 보내지 않는다. 사람이 "나가지 않았음"을 확인한 뒤에만 다시 나간다
//   - 브라우저는 번호도 글도 보내지 않는다(거래처 이름과 납품일만). 솔라피를 직접 부르지 않는다. Secret·API Key 가 브라우저 어디에도 없다
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { startFakeSupabase } from "./fake-supabase.mjs";
import { ROOT } from "../lib/pg.mjs";
import { FAKE_SOLAPI, startFakeSolapi } from "../lib/fake-solapi.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const sb = await startFakeSupabase();
const fake = await startFakeSolapi();
const browser = await chromium.launch();
const SECRET = "test-notify-secret-not-real-0123456789";
const F = FAKE_SOLAPI;
// 서버 함수의 환경변수: 가짜 발송 서버만 부른다
const NOTIFY_ENV = { ORDERNOTE_NOTIFY_SECRET: SECRET, ORDERNOTE_NOTIFY_TEST_BASE_URL: fake.url, ORDERNOTE_NOTIFY_TIMEOUT_MS: "1500" };
Object.assign(sb.notify.env, NOTIFY_ENV);

// 서버 함수를 진짜 Deno 로 띄운다(있을 때만)
const deno = await (async () => {
  const bin = process.env.DENO_BIN || "deno";
  if (spawnSync(bin, ["--version"]).status !== 0) return null;
  const proxy = {};
  for (const k of Object.keys(process.env)) if (/^(https?_proxy|ssl_cert_file|deno_cert|deno_tls_ca_store|node_extra_ca_certs)$/i.test(k)) proxy[k] = process.env[k];
  const port = 26000 + (process.pid % 2000);
  const child = spawn(bin, ["serve", "--quiet", "--allow-net", "--allow-env", "--allow-read", "--port", String(port), "index.ts"], {
    cwd: path.join(ROOT, "supabase/functions/notify"), stdio: ["ignore", "inherit", "ignore"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DENO_DIR: process.env.DENO_DIR || "", DENO_NO_UPDATE_CHECK: "1", ...proxy, NO_PROXY: "127.0.0.1,localhost", ...sb.functionEnv(NOTIFY_ENV) },
  });
  for (let i = 0; i < 300; i++) {
    try { await fetch(`http://127.0.0.1:${port}/`, { method: "OPTIONS" }); sb.setNotifyUrl(`http://127.0.0.1:${port}`); return child; }
    catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  child.kill();
  throw new Error("서버 함수 notify(Deno)가 뜨지 않았습니다");
})();
test.after(async () => { deno?.kill(); await browser.close(); await fake.stop(); await sb.stop(); });

const admin = (sql, vars) => sb.db.admin(sql, vars);
const visible = (page, sel) => page.waitForSelector(sel, { state: "visible", timeout: 15000 });
const hidden = (page, sel) => page.waitForSelector(sel, { state: "hidden", timeout: 15000 });
const waitText = (page, sel, re) => page.waitForFunction(([s, src]) => new RegExp(src).test(document.querySelector(s).textContent), [sel, re.source], { timeout: 20000 });
const text = (page, sel) => page.textContent(sel).then((t) => t.replace(/\s+/g, " ").trim());
const setField = async (page, sel, value) => { await page.fill(sel, value); await page.dispatchEvent(sel, "change"); };
const pad = (n) => String(n).padStart(2, "0");
const now = new Date();
const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
const order = (client, hhmm, body) => `[${client}] [${stamp} ${hhmm}]\n${body}\n---\n`;
const ORDERS = order("가람식당", "20:12", "대파 2단, 양파 1망") + order("모퉁이국밥", "20:25", "대파 3단") + order("솔밭분식", "20:30", "양파 2망") + order("온달고깃집", "20:40", "대파 5단");
const PHONE = { 가람식당: "01000000001", 모퉁이국밥: "01000000002", 솔밭분식: "01000000003", 온달고깃집: "01000000004" };

const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "ko-KR" });
const pc = await context.newPage();
const errors = [];
pc.on("pageerror", (e) => errors.push(e.message));
pc.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|net::ERR_/.test(m.text())) errors.push(m.text()); });
const requests = [];
pc.on("request", (r) => requests.push(r.url()));
const sentBodies = [];             // 브라우저가 알림톡 함수로 보낸 요청의 본문
pc.on("request", (r) => { if (/\/functions\/v1\/notify$/.test(r.url()) && r.method() === "POST") sentBodies.push(r.postData() || ""); });
const bodies = [];                 // 브라우저가 받은 응답(함수·RPC)의 본문
pc.on("response", async (r) => { if (/\/functions\/v1\/notify|\/rest\/v1\/rpc\/notify_/.test(r.url())) { try { bodies.push(await r.text()); } catch { /* 닫힌 응답 */ } } });

/** 읽고 → 확정하고 → 확정했다는 안내가 뜰 때까지 기다린다. */
async function readAndConfirm() {
  await pc.click("#run");
  await waitText(pc, "#progress", /다 읽었어요/);
  await pc.click("#confirm-day");
  await waitText(pc, "#progress", /확정했어요/);
}
async function openPreview() {
  await pc.click('#nav button[data-view="inbox"]');
  await visible(pc, "#notify-send");
  await pc.click("#notify-send");
  await visible(pc, "#notify-dialog");
  await pc.waitForFunction(() => !document.querySelector("#nt-go").hidden && document.querySelector("#nt-progress").textContent === "" && document.querySelector("#nt-summary"));
}
async function sendNow() {
  await pc.click("#nt-go");
  await visible(pc, "#nt-result-summary");
}
const closeDialog = async () => { await pc.click("#nt-close"); await hidden(pc, "#notify-dialog"); };
/** 미리보기의 거래처 카드: [거래처, 상태, 글들] */
const cardsOf = (page) => page.locator("#nt-body .nt-client").evaluateAll((list) => list.map((a) => [a.dataset.ntClient, a.dataset.status, [...a.querySelectorAll("pre")].map((p) => p.textContent)]));
/** 결과 표의 줄: [거래처, 상태, 글] */
const rowsOf = (page) => page.locator("#nt-body tbody tr").evaluateAll((trs) => trs.map((tr) => [tr.dataset.ntClient, tr.dataset.status, tr.children[1].textContent.replace(/\s+/g, " ").trim()]));
/** 주문 처리 화면의 "거래처 확인서"(복사해서 카톡에 붙여넣는 글): { 거래처: 글 } */
const copyTexts = (page) => page.locator('[data-panel="confirm"] article.confirm').evaluateAll((list) => Object.fromEntries(list.map((a) => [a.dataset.client, a.querySelector("pre").textContent])));
const afterHeader = (t) => t.split("\n").slice(1).join("\n");
const NOTE = "\n\n※ 이 메시지는 주문하신 내용을 확인해 드리는 안내입니다.";
const expected = (copy) => `[새벽들유통] 주문 확인 안내\n\n${afterHeader(copy)}${NOTE}`;       // 초안 B 에 확인서 내용을 채운 것

test("준비: 가입 → 유통사 → 기본 사전 → 주문 → 확정. 연결하기 전에는 알림톡 버튼이 없다. 거래처 휴대폰 번호는 형식을 검증하고 숫자만 저장한다", async () => {
  await pc.goto(sb.url);
  await visible(pc, "#view-auth");
  if (await pc.isVisible("#auth-to-signup")) await pc.click("#auth-to-signup");
  await pc.fill("#auth-name", "김대표"); await pc.fill("#auth-email", "owner@notify.test"); await pc.fill("#auth-pw", "password-1234");
  await pc.check("#auth-agree"); await pc.click("#auth-submit");
  await visible(pc, "#view-org");
  await pc.fill("#org-name", "새벽들유통"); await pc.click("#org-create");
  await visible(pc, "#view-onboard");
  await pc.click("#ob-default");
  await visible(pc, "#view-inbox");
  await pc.fill("#orders", ORDERS);
  await readAndConfirm();
  assert.equal(await pc.textContent("#k-orders"), "4건");
  assert.equal(await pc.isVisible("#notify-send"), false, "연결하기 전에는 보내기 버튼이 없다");
  assert.equal(await pc.isVisible("#foot-notify"), false);
  // 거래처 화면: 휴대폰 번호 칸(서버 모드)
  await pc.click('#nav button[data-view="clients"]');
  await visible(pc, "#clients-phone-hint");
  assert.match(await text(pc, "#clients-table thead"), /휴대폰 번호\(알림톡\)/);
  const phone = (name) => `#clients-table tr[data-name="${name}"] input[data-f="phone"]`;
  // 휴대폰 번호가 아닌 값은 저장하지 않는다
  await setField(pc, phone("가람식당"), "02-930-0000");
  await waitText(pc, "#error", /휴대폰 번호를 확인해 주세요/);
  assert.equal(await pc.inputValue(phone("가람식당")), "", "틀린 값은 칸에 남기지 않는다");
  await setField(pc, phone("가람식당"), "010-0000-0001");
  await setField(pc, phone("모퉁이국밥"), "010 0000 0002");
  await setField(pc, phone("솔밭분식"), "+82 10-0000-0003");       // 온달고깃집은 번호를 넣지 않는다
  assert.deepEqual([await pc.inputValue(phone("가람식당")), await pc.inputValue(phone("모퉁이국밥")), await pc.inputValue(phone("솔밭분식")), await pc.inputValue(phone("온달고깃집"))], ["010-0000-0001", "010-0000-0002", "010-0000-0003", ""]);
  await pc.waitForFunction(() => /저장됨/.test(document.querySelector("#sync-status").textContent));
  const saved = JSON.parse(admin("select (data -> 'clients')::text from public.workspaces"));
  assert.deepEqual(Object.fromEntries(Object.entries(saved).map(([n, c]) => [n, c.휴대폰 ?? null])), { 가람식당: "01000000001", 모퉁이국밥: "01000000002", 솔밭분식: "01000000003", 온달고깃집: null }, "숫자만 저장된다. 번호가 없는 거래처에는 칸을 만들지 않는다");
});

test("연결(대표): 초안을 넣으면 변수마다 넣을 값이 짐작된다 → 저장. 키는 화면에 남지 않고, 저장만으로는 아무것도 나가지 않는다", async () => {
  await pc.click('#nav button[data-view="settings"]');
  await visible(pc, "#notify-owner");
  await waitText(pc, "#notify-status", /아직 연결하지 않았습니다/);
  assert.equal(await pc.isDisabled("#notify-test"), true, "연결하기 전에는 시험 발송을 할 수 없다");
  await pc.fill("#notify-key", F.apiKey); await pc.fill("#notify-secret", F.apiSecret);
  await pc.fill("#notify-pf", F.pfId); await pc.fill("#notify-template-id", F.templateId);
  // 초안 A: 변수 다섯 개가 전부 짐작된다
  await pc.click("#notify-draft-a");
  assert.deepEqual(await pc.locator("#notify-vars select").evaluateAll((l) => l.map((s) => [s.dataset.notifyVar, s.value])), [["유통사명", "distributor"], ["거래처명", "client"], ["납품일", "date"], ["구분", "kind"], ["품목수", "count"]]);
  // 변수 이름을 알아보지 못하면 고르라고 한다(저장하지 않는다)
  await pc.fill("#notify-template", "#{가}님 #{주문내용}");
  assert.deepEqual(await pc.locator("#notify-vars select").evaluateAll((l) => l.map((s) => [s.dataset.notifyVar, s.value])), [["가", ""], ["주문내용", "body"]]);
  await pc.click("#notify-save");
  await waitText(pc, "#notify-error", /템플릿의 변수마다 넣을 값을 골라 주세요/);
  assert.equal(admin("select count(*) from public.notify_connections"), "0");
  // 초안 B: 주문 내역을 변수로
  await pc.click("#notify-draft-b");
  assert.deepEqual(await pc.locator("#notify-vars select").evaluateAll((l) => l.map((s) => [s.dataset.notifyVar, s.value])), [["유통사명", "distributor"], ["주문내용", "body"]]);
  await pc.click("#notify-save");
  await waitText(pc, "#notify-status", /연결됨 · API Key 등록됨\(끝 네 글자 REAL\) · 아직 시험 발송을 하지 않았습니다 · 오늘 0건 보냄\(하루 상한 500건\)/);
  assert.deepEqual([await pc.inputValue("#notify-key"), await pc.inputValue("#notify-secret")], ["", ""], "넣은 키는 저장한 뒤 화면에서 지운다");
  assert.equal(await pc.inputValue("#notify-limit"), "500");
  await visible(pc, "#foot-notify");
  assert.deepEqual([fake.calls.length, fake.sent.length], [0, 0]);
  assert.match(admin("select secret_cipher from public.notify_secrets"), /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, "DB 에는 암호문만 있다");
});

test("시험 발송: 한 번 더 눌러야 나간다('실제로 1건이 발송되고 요금이 나갑니다'). 넣은 번호 한 곳으로 시험 문구가 접수된다", async () => {
  await pc.fill("#notify-test-to", "02-000-0000");
  await pc.click("#notify-test");
  await waitText(pc, "#notify-error", /휴대폰 번호만 됩니다/);
  await pc.fill("#notify-test-to", "010-0000-0009");
  await pc.click("#notify-test");
  await waitText(pc, "#notify-test", /실제로 1건이 발송되고 요금이 나갑니다 — 한 번 더/);
  assert.deepEqual([fake.calls.length, admin("select count(*) from public.notify_messages")], [0, "0"], "한 번 누른 것으로는 나가지 않는다");
  await pc.click("#notify-test");
  await waitText(pc, "#notify-test-msg", /접수됨 — 010-\*{4}-0009 로 시험 문구 1건을 솔라피가 접수했습니다\. 휴대폰에 실제로 도착했는지 확인해 주세요/);
  await waitText(pc, "#notify-status", /마지막 시험 발송 접수됨/);
  assert.deepEqual(fake.sent, [{ to: "01000000009", from: null, pfId: F.pfId, templateId: F.templateId, disableSms: true,
    variables: { "#{유통사명}": "새벽들유통", "#{주문내용}": "(시험 발송) 오더노트 알림톡 연결 시험입니다. 실제 주문 확인이 아닙니다." } }]);
  // 잔액이 없으면 시험 발송에서 바로 알 수 있다
  fake.mode.send = "balance";
  await pc.click("#notify-test"); await pc.click("#notify-test");
  await waitText(pc, "#notify-error", /시험 발송 실패: 잔액 부족 — NotEnoughBalance — 잔액이 부족합니다/);
  await waitText(pc, "#notify-status", /마지막 시험 발송 실패/);
  fake.mode.send = "ok";
  assert.equal(fake.sent.length, 1);
});

let COPY;
test("미리보기: 거래처별로 식당이 받을 글, 번호가 없어 빠지는 거래처, 예상 요금을 보여 준다. 미리보기만으로는 아무것도 나가지 않는다", async () => {
  await pc.click('#nav button[data-view="inbox"]');
  await pc.click("#tab-confirm");
  COPY = await copyTexts(pc);
  assert.deepEqual(Object.keys(COPY).sort(), ["가람식당", "모퉁이국밥", "솔밭분식", "온달고깃집"]);
  assert.match(COPY["가람식당"], /^\[새벽들유통\] 주문 확인\n가람식당님, \d+\/\d+ 납품 주문 확인드립니다\. 대파 2단, 양파 1망\n변경은 이 채널로 회신 주세요\.$/);
  const calls = fake.calls.length;
  await openPreview();
  assert.match(await text(pc, "#nt-summary"), /^보낼 거래처 3곳 · 알림톡 3건 · 예상 요금 약 39원 · 번호가 없어 빠지는 거래처 1곳$/);
  assert.match(await text(pc, "#nt-nophone"), /휴대폰 번호가 없어 빠지는 거래처 1곳 — 온달고깃집\. 거래처 화면에서 번호를 넣으면 보낼 수 있습니다/);
  const cards = await cardsOf(pc);
  assert.deepEqual(cards.map((c) => [c[0], c[1]]), [["가람식당", "new"], ["모퉁이국밥", "new"], ["솔밭분식", "new"]]);
  for (const [client, , texts] of cards) assert.deepEqual(texts, [expected(COPY[client])], `${client}: 식당이 받을 글 = 템플릿 + 화면의 확인서 내용`);
  assert.match(await text(pc, '#nt-body [data-nt-client="가람식당"] header'), /가람식당 010-\*{4}-0001 확인서 보내기/, "번호는 가려서 보여 준다");
  assert.match(await text(pc, "#nt-go"), /^보내기 \(3곳 · 3건 · 약 39원\)$/);
  assert.match(await text(pc, "#nt-body"), /알림톡이 실패해도 문자로 대신 보내지 않습니다/);
  assert.deepEqual([fake.calls.length, admin("select count(*) from public.notify_messages where purpose = 'confirm'")], [calls, "0"]);
  // 거래처를 빼면 건수와 예상 요금이 줄어든다
  await pc.uncheck('#nt-body [data-nt-pick="솔밭분식"]');
  assert.match(await text(pc, "#nt-go"), /^보내기 \(2곳 · 2건 · 약 26원\)$/);
  await pc.check('#nt-body [data-nt-pick="솔밭분식"]');
  await closeDialog();
});

test("보내기: 거래처별로 '접수됨 — 도착 미확인'이 보이고, 저장된 번호로 서버가 만든 글이 나간다. 기록 탭에 발송 이력이 남는다", async () => {
  fake.reset();
  await openPreview();
  await sendNow();
  assert.match(await text(pc, "#nt-result-summary"), /^접수됨 3곳 \(도착 미확인\)$/);
  const rows = await rowsOf(pc);
  assert.deepEqual(rows.map((r) => [r[0], r[1]]), [["가람식당", "accepted"], ["모퉁이국밥", "accepted"], ["솔밭분식", "accepted"]]);
  assert.match(rows[0][2], /^접수됨 도착 미확인 — 식당에 도착했는지는 솔라피 화면에서 봅니다$/);
  assert.ok(!/도착함|도착했습니다|발송 성공|전송 완료/.test(await text(pc, "#nt-body")), "접수된 것을 도착·성공으로 보여 주지 않는다");
  assert.deepEqual(fake.sent.map((m) => [m.to, m.disableSms, m.variables["#{유통사명}"], m.variables["#{주문내용}"]]), ["가람식당", "모퉁이국밥", "솔밭분식"].map((n) => [PHONE[n], true, "새벽들유통", afterHeader(COPY[n])]));
  await closeDialog();
  await pc.click('#nav button[data-view="history"]');
  await visible(pc, "#notify-history");
  const hist = await text(pc, "#notify-history-list");
  assert.match(hist, /김대표\s*접수됨 3건/);
  assert.match(hist, /가람식당 \d+\/\d+ 납품 · 번호 끝 0001 — 접수됨 도착 미확인/);
  assert.match(hist, /시험 발송 번호 끝 0009 \(시험 발송\) — 접수됨 도착 미확인/);
  assert.ok(!hist.includes("01000000001"), "이력에는 번호 전체가 없다");
  await pc.click('#nav button[data-view="settings"]');
  await waitText(pc, "#notify-status", /오늘 3건 보냄\(하루 상한 500건\)/);
});

test("다시 누르면 이미 보낸 것은 나가지 않는다", async () => {
  const n = fake.sent.length;
  await openPreview();
  assert.deepEqual((await cardsOf(pc)).map((c) => [c[0], c[1]]), [["가람식당", "sent"], ["모퉁이국밥", "sent"], ["솔밭분식", "sent"]]);
  assert.match(await text(pc, "#nt-summary"), /^보낼 거래처 0곳 · 알림톡 0건 · 예상 요금 약 0원 · 이미 보낸 거래처 3곳 · 번호가 없어 빠지는 거래처 1곳$/);
  assert.equal(await pc.isDisabled("#nt-go"), true);
  assert.match(await text(pc, "#nt-go"), /보낼 것이 없습니다/);
  await closeDialog();
  assert.equal(fake.sent.length, n);
});

test("일부 실패 · 추가분: 확정 뒤 늘어난 줄은 '추가분만' 나가고, 실패한 거래처는 사유가 보이고 '복사해서 직접 보내기'로 바로 간다. 다시 보내면 실패한 것만 나간다", async () => {
  // 온달고깃집에 번호를 넣는다(가짜 서버가 받지 않는 번호). 가람식당은 추가 주문이 들어왔다
  await pc.click('#nav button[data-view="clients"]');
  await setField(pc, '#clients-table tr[data-name="온달고깃집"] input[data-f="phone"]', "010-0000-0004");
  await pc.click('#nav button[data-view="inbox"]');
  await pc.fill("#orders", ORDERS + order("가람식당", "22:30", "대파 4단"));
  await pc.click("#run");
  await waitText(pc, "#progress", /다 읽었어요/);
  // 다시 확정하기 전: 확정한 뒤에 들어온 줄은 넣지 않는다
  await openPreview();
  let cards = await cardsOf(pc);
  assert.deepEqual(cards.map((c) => [c[0], c[1]]), [["가람식당", "sent"], ["모퉁이국밥", "sent"], ["솔밭분식", "sent"], ["온달고깃집", "new"]]);
  assert.match(await text(pc, '#nt-body [data-nt-client="가람식당"]'), /확정한 뒤에 들어온 줄 1개는 넣지 않았습니다 — 납품분을 다시 확정하면 "추가분"으로 따로 보낼 수 있습니다/);
  await closeDialog();
  await pc.click("#confirm-day");
  await waitText(pc, "#progress", /확정했어요/);
  fake.reset();
  fake.mode.send = "partial";
  fake.badNumbers.add(PHONE["온달고깃집"]);
  await openPreview();
  cards = await cardsOf(pc);
  assert.deepEqual(cards.map((c) => [c[0], c[1]]), [["가람식당", "added"], ["모퉁이국밥", "sent"], ["솔밭분식", "sent"], ["온달고깃집", "new"]]);
  assert.match(cards[0][2][0], /^\[새벽들유통\] 주문 확인 안내\n\n※ 추가 주문분입니다\. 앞서 보내 드린 확인 내용에 더해집니다\.\n가람식당님, \d+\/\d+ 납품 주문 확인드립니다\. 대파 4단\n변경은 이 채널로 회신 주세요\./);
  assert.match(await text(pc, '#nt-body [data-nt-client="가람식당"] header'), /추가분만 앞서 보낸 것에 더해진 줄/);
  await sendNow();
  assert.match(await text(pc, "#nt-result-summary"), /^접수됨 1곳 \(도착 미확인\) · 실패 1곳$/);
  const rows = await rowsOf(pc);
  assert.deepEqual(rows.map((r) => [r[0], r[1]]), [["가람식당", "accepted"], ["온달고깃집", "failed"]]);
  assert.match(rows[1][2], /^실패 솔라피가 거절함 — FAKE-3104 — 카카오톡으로 받을 수 없는 번호입니다\(•••\)\. 복사해서 직접 보내기$/);
  assert.deepEqual(fake.sent.map((m) => m.to), [PHONE["가람식당"]]);
  // 실패한 거래처: 복사해서 직접 보내기 → 창이 닫히고 그 거래처의 확인서(복사 버튼)로 간다. 복사 방식은 그대로다
  await pc.click('#nt-body [data-nt-copy="온달고깃집"]');
  await hidden(pc, "#notify-dialog");
  assert.equal(await pc.getAttribute("#tab-confirm", "aria-selected"), "true");
  assert.equal(await pc.evaluate(() => document.activeElement.closest("article.confirm")?.dataset.client), "온달고깃집");
  assert.equal((await copyTexts(pc))["온달고깃집"], COPY["온달고깃집"], "복사하는 확인서는 그대로다");
  // 고친 뒤(가짜 서버가 그 번호를 받게 한 뒤) 다시 보낸다: 실패했던 것만 나간다
  fake.mode.send = "ok";
  await openPreview();
  assert.deepEqual((await cardsOf(pc)).map((c) => [c[0], c[1]]), [["가람식당", "sent"], ["모퉁이국밥", "sent"], ["솔밭분식", "sent"], ["온달고깃집", "new"]]);
  await sendNow();
  assert.deepEqual((await rowsOf(pc)).map((r) => [r[0], r[1]]), [["온달고깃집", "accepted"]]);
  assert.deepEqual(fake.sent.map((m) => m.to), [PHONE["가람식당"], PHONE["온달고깃집"]]);
  await closeDialog();
});

test("잔액 부족: 사유가 따로 보이고, 첫 건에서 멈춰 남은 것은 보내지 않는다. 충전한 뒤 다시 누르면 나간다", async () => {
  await pc.fill("#orders", ORDERS + order("가람식당", "22:30", "대파 4단") + order("모퉁이국밥", "23:00", "양파 3망") + order("솔밭분식", "23:05", "대파 1단"));
  await readAndConfirm();
  fake.reset();
  fake.mode.send = "balance";
  await openPreview();
  assert.deepEqual((await cardsOf(pc)).filter((c) => c[1] !== "sent").map((c) => [c[0], c[1]]), [["모퉁이국밥", "added"], ["솔밭분식", "added"]]);
  await sendNow();
  assert.match(await text(pc, "#nt-result-summary"), /^접수됨 0곳 \(도착 미확인\) · 실패 1곳 · 보내지 않음 1곳$/);
  assert.match(await text(pc, "#nt-stop"), /솔라피 잔액이 부족합니다\. 솔라피에서 충전한 뒤 다시 보내 주세요\. 남은 것은 보내지 않았습니다/);
  const rows = await rowsOf(pc);
  assert.deepEqual(rows.map((r) => [r[0], r[1]]), [["모퉁이국밥", "failed"], ["솔밭분식", "not_sent"]]);
  assert.match(rows[0][2], /^실패 잔액 부족 — NotEnoughBalance — 잔액이 부족합니다/);
  assert.match(rows[1][2], /^보내지 않음 아래 사유로 솔라피를 부르지 않았습니다/);
  assert.deepEqual([fake.calls.length, fake.sent.length], [1, 0], "한 번만 부르고 멈췄다");
  await closeDialog();
  fake.mode.send = "ok";
  await openPreview();
  await sendNow();
  assert.match(await text(pc, "#nt-result-summary"), /^접수됨 2곳 \(도착 미확인\)$/);
  assert.deepEqual(fake.sent.map((m) => m.to), [PHONE["모퉁이국밥"], PHONE["솔밭분식"]]);
  await closeDialog();
});

test("응답 없음: '보냈는지 알 수 없음'으로 보이고, 다시 눌러도 보내지 않는다. 사람이 '나가지 않았음'을 확인한 뒤에만 다시 나간다", async () => {
  await pc.fill("#orders", ORDERS + order("가람식당", "22:30", "대파 4단") + order("모퉁이국밥", "23:00", "양파 3망") + order("솔밭분식", "23:05", "대파 1단") + order("모퉁이국밥", "23:30", "대파 9단"));
  await readAndConfirm();
  fake.reset();
  fake.mode.send = "hang";
  await openPreview();
  await sendNow();
  assert.match(await text(pc, "#nt-result-summary"), /^접수됨 0곳 \(도착 미확인\) · 보냈는지 알 수 없음 1곳$/);
  const rows = await rowsOf(pc);
  assert.deepEqual(rows.map((r) => [r[0], r[1]]), [["모퉁이국밥", "unknown"]]);
  assert.match(rows[0][2], /^보냈는지 알 수 없음 응답 없음 — 다시 보내지 않습니다\. 솔라피 화면이나 식당에 확인한 뒤: 나갔음 나가지 않았음/);
  assert.match(await text(pc, "#nt-stop"), /솔라피의 응답을 받지 못했습니다/);
  assert.equal(fake.calls.length, 1, "한 번만 불렀다");
  await closeDialog();
  fake.mode.send = "ok";
  // 다시 눌러도 보내지 않는다
  await openPreview();
  const again = await cardsOf(pc);
  assert.deepEqual(again.map((c) => [c[0], c[1]]), [["가람식당", "sent"], ["모퉁이국밥", "sent"], ["솔밭분식", "sent"], ["온달고깃집", "sent"]]);
  assert.match(await text(pc, '#nt-body [data-nt-client="모퉁이국밥"]'), /보냈는지 알 수 없는 것 1건 — 기록 탭에서 확인/);
  assert.equal(await pc.isDisabled("#nt-go"), true);
  await closeDialog();
  assert.deepEqual([fake.calls.length, fake.sent.length], [1, 0]);
  // 기록 탭에서 "나가지 않았음"을 누른다 → 그 추가분이 다시 나갈 수 있게 된다
  await pc.click('#nav button[data-view="history"]');
  await visible(pc, '#notify-history-list [data-nt-resolve] button[data-went="0"]');
  await pc.click('#notify-history-list [data-nt-resolve] button[data-went="0"]');
  await waitText(pc, "#notify-history-list", /나가지 않은 것으로 확인\(김대표\)/);
  await openPreview();
  assert.deepEqual((await cardsOf(pc)).filter((c) => c[1] !== "sent").map((c) => [c[0], c[1]]), [["모퉁이국밥", "added"]]);
  await sendNow();
  assert.match(await text(pc, "#nt-result-summary"), /^접수됨 1곳 \(도착 미확인\)$/);
  assert.deepEqual(fake.sent.map((m) => [m.to, /대파 9단/.test(m.variables["#{주문내용}"])]), [[PHONE["모퉁이국밥"], true]]);
  await closeDialog();
});

test("직원: 연결 설정과 시험 발송은 보이지 않고(대표만), 편집 중이 아니면 보내기 버튼이 없다", async () => {
  const owner = admin("select id from auth.users where email = 'owner@notify.test'");
  const code = sb.db.rpc(owner, "create_invite").code;
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "ko-KR" });
  const pc2 = await ctx2.newPage();
  const errors2 = [];
  pc2.on("pageerror", (e) => errors2.push(e.message));
  await pc2.goto(`${sb.url}/?invite=${code}`);
  await visible(pc2, "#view-auth");
  if (await pc2.isVisible("#auth-to-signup")) await pc2.click("#auth-to-signup");
  await pc2.fill("#auth-name", "이담당"); await pc2.fill("#auth-email", "staff@notify.test"); await pc2.fill("#auth-pw", "password-5678");
  await pc2.check("#auth-agree"); await pc2.click("#auth-submit");
  await visible(pc2, "#view-org");
  await pc2.click("#org-join");
  await visible(pc2, "#view-inbox");
  await visible(pc2, "#lock-banner");                    // 대표가 편집 중 → 읽기 전용
  await visible(pc2, "#results");
  await visible(pc2, "#foot-notify");
  assert.equal(await pc2.isVisible("#notify-send"), false, "편집 중인 사람만 보낸다");
  await pc2.click('#nav button[data-view="settings"]');
  await visible(pc2, "#notify-card");
  await waitText(pc2, "#notify-status", /^연결됨 · /);
  assert.equal(await pc2.isVisible("#notify-owner"), false, "연결 설정·시험 발송은 대표만");
  assert.ok(!(await text(pc2, "#notify-status")).includes("REAL"), "직원에게는 키 끝자리도 보이지 않는다");
  await pc2.click('#nav button[data-view="history"]');
  await visible(pc2, "#notify-history");
  assert.deepEqual(errors2, []);
  await ctx2.close();
});

test("브라우저는 번호도 글도 보내지 않는다(거래처 이름과 납품일만). 솔라피를 직접 부르지 않는다. Secret·API Key 는 브라우저 어디에도 없다", async () => {
  const fakeHost = new URL(fake.url).host;
  assert.deepEqual(requests.filter((u) => /solapi\.com|\/messages\/v4\//.test(u) || new URL(u).host === fakeHost), [], "솔라피(가짜 서버 포함)로 가는 요청이 브라우저에서 나가지 않았다");
  assert.ok(requests.some((u) => /\/functions\/v1\/notify$/.test(u)));
  // 미리보기·보내기 요청: 정해진 키만 있고, 번호·확인서 글이 없다
  const picks = sentBodies.map((b) => JSON.parse(b)).filter((b) => b.action === "preview" || b.action === "send");
  assert.ok(picks.filter((b) => b.action === "send").length >= 6 && picks.filter((b) => b.action === "preview").length >= 10, `요청 ${picks.length}개`);
  for (const b of picks) {
    assert.ok(Object.keys(b).every((k) => ["action", "date", "clients", "resend", "seen"].includes(k)), JSON.stringify(Object.keys(b)));
    const raw = JSON.stringify(b);
    assert.ok(!/0100000000\d|010-0000|납품 주문 확인드립니다|주문 확인 안내|대파|양파/.test(raw), `요청에 번호나 글이 있다: ${raw.slice(0, 200)}`);
    if (b.action === "send") assert.ok(b.clients.every((c) => Object.keys(PHONE).includes(c)) && Object.values(b.seen).every((t) => /^[0-9a-f]{64}$/.test(t)));
  }
  // Secret·API Key: 브라우저가 받은 응답·화면·브라우저 저장소·DB(암호문 말고)·함수 로그 어디에도 없다
  assert.ok(bodies.length > 30 && sb.notify.responses.length > 15);
  const page = await pc.evaluate(() => document.documentElement.outerHTML + JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + [...document.querySelectorAll("input, textarea")].map((i) => i.value).join("\n"));
  const dump = ["notify_connections", "notify_messages", "notify_calls", "workspaces", "sessions"].map((t) => admin(`select coalesce(json_agg(x), '[]')::text from public.${t} x`)).join("\n");
  const haystacks = { "브라우저가 받은 응답": bodies.join("\n"), "함수가 내보낸 응답": sb.notify.responses.join("\n"), 화면과저장소: page, DB: dump, 함수로그: sb.notify.logs.join("\n") };
  for (const [where, hay] of Object.entries(haystacks)) for (const s of [F.apiSecret, F.apiKey, SECRET]) assert.ok(!hay.includes(s), `${where}에 키가 있다`);
  assert.ok(!/key_cipher|secret_cipher|signature=|HMAC-SHA256/.test(haystacks["브라우저가 받은 응답"] + haystacks["함수가 내보낸 응답"] + page));
  // 전화번호: 함수의 응답과 로그에는 번호 전체가 없다(가려서 나간다). 발송 기록에도 없다
  for (const where of ["브라우저가 받은 응답", "함수가 내보낸 응답", "함수로그"]) assert.ok(!/0100000000\d/.test(haystacks[where]), `${where}에 번호 전체가 있다`);
  assert.ok(!/0100000000\d/.test(admin("select coalesce(json_agg(x), '[]')::text from public.notify_messages x")));
  if (!deno) assert.ok(sb.notify.logs.every((l) => /^[a-z_]{1,40}$/.test(l) || /^message_(failed|unknown) [a-z_]+ to=\*{4}\d{4}$/.test(l)), sb.notify.logs.join(" | "));
});

test("연결 지우기(대표): 저장된 키도 지워지고 보내기 버튼이 사라진다. 확인서 복사는 그대로 된다", async () => {
  await pc.click('#nav button[data-view="settings"]');
  await visible(pc, "#notify-disconnect");
  await pc.click("#notify-disconnect");
  await waitText(pc, "#notify-disconnect", /저장된 키도 지워집니다 — 한 번 더/);
  assert.equal(admin("select count(*) from public.notify_secrets"), "1", "한 번 누른 것으로는 지워지지 않는다");
  await pc.click("#notify-disconnect");
  await waitText(pc, "#notify-msg", /연결을 지웠습니다\. 저장된 키도 지웠습니다/);
  assert.deepEqual([admin("select count(*) from public.notify_connections"), admin("select count(*) from public.notify_secrets")], ["0", "0"]);
  await hidden(pc, "#foot-notify");
  await pc.click('#nav button[data-view="inbox"]');
  await visible(pc, "#results");
  assert.equal(await pc.isVisible("#notify-send"), false);
  await pc.click("#tab-confirm");
  assert.equal(await pc.locator('[data-panel="confirm"] [data-copy]').count(), 4, "복사 방식은 그대로 있다");
  assert.ok(Number(admin("select count(*) from public.notify_messages")) >= 9, "발송 이력은 남는다");
  assert.deepEqual(errors, []);
});
