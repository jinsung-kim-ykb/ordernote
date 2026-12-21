// 화면 통합 테스트(2단계: 카카오톡 채널로 주문 받기): node --test tests/e2e/kakao.e2e.mjs
// 가짜 Supabase(tests/e2e/fake-supabase.mjs — 인증은 흉내, DB 는 진짜 PostgreSQL + 진짜 마이그레이션)와 실제 브라우저(Playwright) 두 개로 확인한다.
// 식당이 채널에 글을 보내는 것은 "카카오가 스킬 서버로 보내는 것과 같은 모양의 가짜 요청"(tests/lib/kakao.mjs)을 스킬 주소로 POST 해서 흉내 낸다.
//   - Deno 가 있으면 수신 함수 파일(supabase/functions/kakao-in/index.ts)을 진짜로 띄워서 받고,
//   - 없으면 그 함수의 알맹이(kakao-in-core.mjs)를 가짜 Supabase 안에서 그대로 돌려 받는다. DB 함수는 어느 쪽이든 진짜다.
// 실제 카카오 서버·Supabase 프로젝트에는 접속하지 않는다. 필요: PostgreSQL(psql), Playwright.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { startFakeSupabase } from "./fake-supabase.mjs";
import { ROOT } from "../lib/pg.mjs";
import { kakaoBody, replyText } from "../lib/kakao.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const sb = await startFakeSupabase();
const browser = await chromium.launch();

const fn = await (async () => {
  const bin = process.env.DENO_BIN || "deno";
  if (spawnSync(bin, ["--version"]).status !== 0) return null;
  const port = 20000 + (process.pid % 2000);
  const proxy = {};
  for (const k of Object.keys(process.env)) if (/^(https?_proxy|ssl_cert_file|deno_cert|deno_tls_ca_store|node_extra_ca_certs)$/i.test(k)) proxy[k] = process.env[k];
  const child = spawn(bin, ["serve", "--quiet", "--allow-net", "--allow-env", "--allow-read", "--port", String(port), "index.ts"], {
    cwd: path.join(ROOT, "supabase/functions/kakao-in"), stdio: ["ignore", "inherit", "ignore"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DENO_DIR: process.env.DENO_DIR || "", ...proxy, NO_PROXY: "127.0.0.1,localhost", ...sb.functionEnv() },
  });
  for (let i = 0; i < 300; i++) {
    try { await fetch(`http://127.0.0.1:${port}/`, { method: "OPTIONS" }); sb.setKakaoInUrl(`http://127.0.0.1:${port}`); return child; }
    catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  child.kill();
  throw new Error("수신 함수(Deno)가 뜨지 않았습니다");
})();
test.after(async () => { fn?.kill(); await browser.close(); await sb.stop(); });

async function newPc(label) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "ko-KR" });
  const page = await context.newPage();
  page.errors = [];
  page.on("pageerror", (e) => page.errors.push(`${label}: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|net::ERR_/.test(m.text())) page.errors.push(`${label} console: ${m.text()}`); });
  return page;
}
const visible = (page, sel) => page.waitForSelector(sel, { state: "visible", timeout: 15000 });
const hiddenSel = (page, sel) => page.waitForSelector(sel, { state: "hidden", timeout: 15000 });
async function signUp(page, { name, email, password = "password-1234" }) {
  await visible(page, "#view-auth");
  if (await page.isVisible("#auth-to-signup")) await page.click("#auth-to-signup");
  await page.fill("#auth-name", name);
  await page.fill("#auth-email", email);
  await page.fill("#auth-pw", password);
  await page.check("#auth-agree");
  await page.click("#auth-submit");
}
/** 서버와 바로 맞추게 한다(화면으로 돌아왔을 때와 같은 신호). 평소에는 20초마다 받은 주문 건수를 확인한다. */
const poke = (page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
const admin = (sql, vars) => sb.db.admin(sql, vars);
const stored = () => Number(admin("select count(*) from public.kakao_messages"));
const waitText = (page, sel, re) => page.waitForFunction(([s, src]) => new RegExp(src).test(document.querySelector(s).textContent), [sel, re.source], { timeout: 15000 });
const detailRows = (page) => page.locator('[data-panel="detail"] tbody tr').allTextContents().then((rows) => rows.map((t) => t.replace(/\s+/g, " ").trim()));
/** 조건이 참이 될 때까지 기다린다(서버 쪽 상태처럼 화면에서 기다릴 수 없는 것). */
async function until(check, what, ms = 15000) {
  const t0 = Date.now();
  while (!(await check())) {
    if (Date.now() - t0 > ms) throw new Error(`시간 초과: ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** 식당(user)이 유통사 채널에 글을 보낸다 = 카카오가 스킬 주소로 보내는 요청. 돌려주는 값: [HTTP 상태, 식당에게 보이는 답]. */
async function sendToChannel(skillUrl, user, text, extra = {}) {
  const r = await fetch(skillUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(kakaoBody({ user, text, ...extra })) });
  return [r.status, replyText(await r.json())];
}

const pc1 = await newPc("PC1"), pc2 = await newPc("PC2");
const DEFAULT_REPLY = "주문 접수했습니다. 확인 후 안내드리겠습니다.";
const FAILED = "지금 접수가 되지 않습니다. 전화로 알려 주세요.";
let skillUrl = "", token = "";

test("설정: 대표만 스킬 주소를 만든다 · 주소는 만들 때 한 번만 보이고 서버에는 해시만 남는다", async () => {
  await pc1.goto(sb.url);
  await signUp(pc1, { name: "김대표", email: "owner@saebyeok.test" });
  await visible(pc1, "#view-org");
  await pc1.fill("#org-name", "새벽들유통");
  await pc1.click("#org-create");
  await visible(pc1, "#view-onboard");
  await pc1.click("#ob-default");
  await visible(pc1, "#view-inbox");
  assert.equal(await pc1.isVisible("#kakao-in"), false, "받은 주문이 없으면 알림이 없다");
  await pc1.click('#nav button[data-view="settings"]');
  await visible(pc1, "#kakao-card");
  await visible(pc1, "#kakao-owner");
  await waitText(pc1, "#kakao-status", /아직 스킬 주소를 만들지 않았습니다/);
  assert.equal(await pc1.inputValue("#kakao-url"), "");
  assert.equal(await pc1.isDisabled("#kakao-url-copy"), true);
  assert.equal(await pc1.isDisabled("#kakao-enabled"), true, "주소가 없으면 수신을 켤 수 없다");
  assert.equal(await pc1.inputValue("#kakao-reply"), DEFAULT_REPLY);
  assert.equal(await pc1.locator('#kakao-card a[href$="docs/KAKAO_SETUP.md"]').count(), 1, "연결 안내서 링크");
  // 주소 만들기 → 주소가 보이고 수신이 켜진다
  await pc1.click("#kakao-rotate");
  await pc1.waitForFunction(() => /\/functions\/v1\/kakao-in\/[0-9a-f]{64}$/.test(document.querySelector("#kakao-url").value));
  skillUrl = await pc1.inputValue("#kakao-url");
  token = skillUrl.split("/").pop();
  assert.ok(skillUrl.startsWith(`${sb.url}/functions/v1/kakao-in/`));
  await waitText(pc1, "#kakao-status", /수신 켜짐 · 아직 받은 글이 없습니다/);
  assert.equal(await pc1.isChecked("#kakao-enabled"), true);
  assert.equal(await pc1.isDisabled("#kakao-url-copy"), false);
  assert.equal(await pc1.textContent("#kakao-rotate"), "주소 다시 만들기");
  // 서버에는 토큰이 아니라 해시만 있다. 브라우저 저장소에도 토큰을 남기지 않는다
  const row = admin("select row_to_json(c)::text from public.kakao_channels c");
  assert.ok(!row.includes(token) && /"token_hash":"[0-9a-f]{64}"/.test(row));
  assert.ok(!(await pc1.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).includes(token));
  // 직원(다른 PC): 카드는 보이지만 주소·켜기/끄기·답장 문구는 없다
  await pc1.click("#invite-create");
  await visible(pc1, "#invite-list .invite-code");
  const code = (await pc1.textContent("#invite-list .invite-code")).trim();
  await pc2.goto(`${sb.url}/?invite=${code}`);
  await signUp(pc2, { name: "이담당", email: "staff@saebyeok.test" });
  await visible(pc2, "#view-org");
  await pc2.click("#org-join");
  await visible(pc2, "#view-inbox");
  await pc2.click('#nav button[data-view="settings"]');
  await visible(pc2, "#kakao-card");
  await waitText(pc2, "#kakao-status", /수신 켜짐/);
  assert.equal(await pc2.isVisible("#kakao-owner"), false);
  assert.ok(!(await pc2.content()).includes(token), "직원 화면에는 주소가 없다");
  await pc2.click('#nav button[data-view="inbox"]');
});

test("수신 → 접수 답장 → 화면: 받은 주문을 가져오면 처음 보는 발신자의 거래처를 지정하게 한다", async () => {
  await pc1.click('#nav button[data-view="inbox"]');
  // 식당이 채널에 글을 보낸다 → 바로 접수 답장을 받고, 서버에 쌓인다
  assert.deepEqual(await sendToChannel(skillUrl, "kakao-user-garam", "사장님 대파 2단이랑 양파 1망 주세요\n<b>굵게</b> <img src=x onerror=alert(1)>"), [200, DEFAULT_REPLY]);
  assert.equal(stored(), 1);
  assert.equal(admin("select taken_at is null from public.kakao_messages"), "t", "아직 화면으로 가져가지 않았다(서버는 쌓아 두기만 한다)");
  // 주문 처리 화면에 건수가 뜬다
  await poke(pc1);
  await visible(pc1, "#kakao-in");
  assert.match(await pc1.textContent("#kakao-in-text"), /카카오톡 채널로 받은 주문 1건 · 처음 보는 발신자 1명/);
  assert.equal((await pc1.textContent("#kakao-in-import")).trim(), "받은 주문 1건 가져오기");
  assert.equal(await pc1.inputValue("#orders"), "", "누르기 전에는 오늘 작업에 들어오지 않는다");
  // 가져오기 → 처음 보는 발신자: 거래처를 지정하는 창
  await pc1.click("#kakao-in-import");
  await visible(pc1, "#kakao-assign");
  assert.equal(await pc1.locator("#kakao-assign .kakao-sender").count(), 1);
  assert.match(await pc1.textContent("#kakao-assign .kakao-body"), /사장님 대파 2단이랑 양파 1망 주세요\n<b>굵게<\/b> <img src=x onerror=alert\(1\)>/, "받은 글은 글자 그대로 보인다");
  assert.equal(await pc1.locator("#kakao-assign .kakao-body b, #kakao-assign .kakao-body img").count(), 0, "받은 글이 HTML 로 해석되지 않는다");
  assert.equal(await pc1.inputValue("#orders"), "", "지정하기 전에는 가져오지 않는다");
  assert.equal(admin("select count(*) from public.kakao_messages where taken_at is not null"), "0");
  // 아무것도 고르지 않고 누르면 안내만
  await pc1.click("#kakao-assign-go");
  assert.match(await pc1.textContent("#kakao-assign-msg"), /하나 이상 지정/);
  // 새 거래처 만들기
  await pc1.selectOption('#kakao-assign select[data-role="client"]', { label: "새 거래처 만들기…" });
  await visible(pc1, '#kakao-assign input[data-role="new"]');
  await pc1.click("#kakao-assign-go");
  assert.match(await pc1.textContent("#kakao-assign-msg"), /새 거래처 이름/);
  await pc1.fill('#kakao-assign input[data-role="new"]', "가람식당");
  await pc1.click("#kakao-assign-go");
  await hiddenSel(pc1, "#kakao-assign");
  await hiddenSel(pc1, "#kakao-in");
  // 오늘 작업에 붙여넣기와 같은 형식으로 들어왔고, 바로 읽혔다
  const at = admin("select to_char(received_at at time zone 'Asia/Seoul', 'YYYY-MM-DD HH24:MI') from public.kakao_messages");
  assert.equal(await pc1.inputValue("#orders"), `[가람식당] [${at}]\n사장님 대파 2단이랑 양파 1망 주세요\n<b>굵게</b> <img src=x onerror=alert(1)>\n---\n`);
  await visible(pc1, "#results");
  assert.equal(await pc1.textContent("#k-orders"), "1건");
  assert.match(await pc1.textContent("#parse-status"), /오더노트 기본 형식 · 메시지 1개 → 주문 1건 · 거래처 1곳/);
  assert.match(await pc1.textContent("#progress"), /받은 주문 1건을 가져왔습니다/);
  assert.equal(await pc1.textContent("#nav-clients"), "1", "새 거래처가 만들어졌다");
  // 서버: 오늘 작업에 저장된 뒤에 '가져감' 표시가 찍혔고, 발신자에 거래처가 기억됐다
  assert.equal(admin("select count(*) from public.kakao_messages where taken_at is not null"), "1");
  assert.match(admin("select data->>'ordersText' from public.sessions"), /\[가람식당\] \[.*\]\n사장님 대파 2단/);
  assert.equal(admin("select client_name from public.kakao_senders where sender_key = 'kakao-user-garam'"), "가람식당");
  assert.equal(admin("select data->'clients' ? '가람식당' from public.workspaces"), "t");
});

test("한 번 지정하면 다음 글은 묻지 않고 그 거래처로 들어온다 · 같은 요청은 한 번만 · 붙여넣은 것과 결과가 같다", async () => {
  // 같은 식당이 또 보낸다. 같은 요청이 두 번 와도(다시 보내기) 한 번만 저장된다
  assert.deepEqual(await sendToChannel(skillUrl, "kakao-user-garam", "아 그리고 무 2개 추가요"), [200, DEFAULT_REPLY]);
  assert.deepEqual(await sendToChannel(skillUrl, "kakao-user-garam", "아 그리고 무 2개 추가요"), [200, DEFAULT_REPLY]);
  assert.equal(stored(), 2);
  await poke(pc1);
  await visible(pc1, "#kakao-in");
  assert.match(await pc1.textContent("#kakao-in-text"), /받은 주문 1건$/, "처음 보는 발신자가 아니다");
  await pc1.click("#kakao-in-import");
  await hiddenSel(pc1, "#kakao-in");
  assert.equal(await pc1.isVisible("#kakao-assign"), false, "거래처를 다시 묻지 않는다");
  const text = await pc1.inputValue("#orders");
  assert.match(text, /\[가람식당\] \[[^\]]+\]\n사장님 대파 2단[\s\S]*---\n\[가람식당\] \[[^\]]+\]\n아 그리고 무 2개 추가요\n---\n$/);
  assert.equal(admin("select count(*) from public.kakao_messages where taken_at is null"), "0");
  // 같은 거래처의 연속 메시지는 붙여넣었을 때처럼 한 주문으로 묶인다(설정의 묶는 간격 10분)
  await waitText(pc1, "#parse-status", /메시지 2개 → 주문 1건/);
  await waitText(pc1, "#k-orders", /^1건$/);
  await pc1.click('[role="tab"][data-tab="detail"]');
  const imported = await detailRows(pc1);
  assert.ok(imported.length >= 3 && imported.some((r) => /대파/.test(r)) && imported.some((r) => /무/.test(r)), `가져온 결과: ${imported}`);
  // 같은 글을 비우고 손으로 붙여넣으면 결과가 같다
  await pc1.click("#clear-orders");
  await pc1.waitForFunction(() => document.querySelector("#orders").value === "");
  await pc1.fill("#orders", text);
  await pc1.click("#run");
  await waitText(pc1, "#progress", /다 읽었어요/);
  assert.deepEqual(await detailRows(pc1), imported, "붙여넣은 결과 = 가져온 결과");
  await pc1.click('[role="tab"][data-tab="queue"]');
});

test("읽기 전용으로 연 사람은 가져올 수 없다 (편집 중인 사람만)", async () => {
  await sendToChannel(skillUrl, "kakao-user-garam", "계란 2판");
  // PC2 는 PC1 이 편집 중이라 읽기 전용이다: 건수는 보이지만 가져오기 버튼이 없다
  await poke(pc2);
  await visible(pc2, "#lock-banner");
  await visible(pc2, "#kakao-in");
  assert.match(await pc2.textContent("#kakao-in-text"), /받은 주문 1건 — 오늘 작업을 편집 중인 사람만 가져올 수 있습니다/);
  assert.equal(await pc2.isVisible("#kakao-in-import"), false);
  // 화면을 거치지 않고 서버 함수를 직접 불러도 거절된다
  const jwt = await pc2.evaluate(() => JSON.parse(localStorage.getItem("ordernote.auth")).access_token);
  const id = Number(admin("select id from public.kakao_messages where taken_at is null"));
  const direct = await fetch(`${sb.url}/rest/v1/rpc/kakao_take`, { method: "POST", headers: { "content-type": "application/json", apikey: sb.publishableKey, authorization: `Bearer ${jwt}` }, body: JSON.stringify({ p_client: "아무창", p_ids: [id] }) });
  assert.deepEqual([direct.status, (await direct.json()).message], [400, "not_editor"]);
  assert.equal(admin("select count(*) from public.kakao_messages where taken_at is null"), "1");
  // 로그인하지 않은 사람은 받은 글을 읽을 수 없다
  const anon = await fetch(`${sb.url}/rest/v1/rpc/kakao_pending`, { method: "POST", headers: { "content-type": "application/json", apikey: sb.publishableKey }, body: "{}" });
  assert.equal(anon.status, 403);
  // 편집 중인 PC1 이 가져온다 → PC2 화면에도 들어온다(읽기 전용으로)
  await poke(pc1);
  await visible(pc1, "#kakao-in");
  await pc1.click("#kakao-in-import");
  await hiddenSel(pc1, "#kakao-in");
  await pc1.waitForFunction(() => document.querySelector("#orders").value.includes("계란 2판"));
  await poke(pc2);
  await pc2.waitForFunction(() => document.querySelector("#orders").value.includes("계란 2판"));
  await hiddenSel(pc2, "#kakao-in");
});

test("답장 문구를 바꾸면 식당이 그 문구를 받는다 · 수신을 끄면 저장하지 않고 실패를 알린다", async () => {
  await pc1.click('#nav button[data-view="settings"]');
  await visible(pc1, "#kakao-owner");
  await waitText(pc1, "#kakao-status", /수신 켜짐 · 마지막으로 받은 때 \d+\/\d+ \d\d:\d\d/);
  await pc1.fill("#kakao-reply", "새벽들유통입니다. 접수했습니다!");
  await pc1.click("#kakao-reply-save");
  await waitText(pc1, "#kakao-reply-msg", /저장했습니다/);
  assert.deepEqual(await sendToChannel(skillUrl, "kakao-user-ondal", "삼겹살 10kg"), [200, "새벽들유통입니다. 접수했습니다!"]);
  const n = stored();
  // 수신 끄기
  await pc1.uncheck("#kakao-enabled");
  await waitText(pc1, "#kakao-status", /수신 꺼짐/);
  assert.deepEqual(await sendToChannel(skillUrl, "kakao-user-ondal", "목살 5kg"), [200, FAILED]);
  assert.equal(stored(), n, "꺼 둔 동안 온 글은 저장하지 않는다");
  await pc1.check("#kakao-enabled");
  await waitText(pc1, "#kakao-status", /수신 켜짐/);
  // 기본 문구로 되돌리기
  await pc1.click("#kakao-reply-reset");
  await pc1.waitForFunction((v) => document.querySelector("#kakao-reply").value === v, DEFAULT_REPLY);
  assert.deepEqual(await sendToChannel(skillUrl, "kakao-user-ondal", "목살 5kg"), [200, DEFAULT_REPLY]);
  // 모르는 토큰 · 형식이 틀린 요청은 저장되지 않는다
  const before = stored();
  assert.deepEqual(await sendToChannel(skillUrl.replace(/[0-9a-f]{64}$/, "0".repeat(64)), "kakao-user-ondal", "상추 1박스"), [200, FAILED]);
  const bad = await fetch(skillUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ 본문: "카카오 요청 모양이 아님" }) });
  assert.deepEqual([bad.status, await bad.json()], [400, { error: "invalid_input" }]);
  assert.equal((await fetch(skillUrl)).status, 405);
  assert.equal(stored(), before);
});

test("사진 메시지는 '사진·파일 주문'으로 보이고, 주문이 아닌 발신자는 차단하면 더 받지 않는다 · 기존 거래처에서 고르기", async () => {
  await sendToChannel(skillUrl, "kakao-user-photo", "", { utterance: "" });            // 글 없이 온 메시지(사진)
  await sendToChannel(skillUrl, "kakao-user-spam", "대출 상담 받으세요 https://example.invalid/ad");
  await pc1.click('#nav button[data-view="inbox"]');
  await poke(pc1);
  await visible(pc1, "#kakao-in");
  await waitText(pc1, "#kakao-in-text", /받은 주문 4건 · 처음 보는 발신자 3명/);
  await pc1.click("#kakao-in-import");
  await visible(pc1, "#kakao-assign");
  assert.equal(await pc1.locator("#kakao-assign .kakao-sender").count(), 3);
  const row = (re) => pc1.locator("#kakao-assign .kakao-sender", { hasText: re });
  assert.match(await row(/사진·파일 주문/).textContent(), /사진·파일 주문 — 담당자 확인/);
  // 삼겹살 보낸 곳: 새 거래처 / 사진 보낸 곳: 기존 거래처(가람식당)에서 고르기 / 광고: 차단
  await row(/삼겹살/).locator('select[data-role="client"]').selectOption({ label: "새 거래처 만들기…" });
  await row(/삼겹살/).locator('input[data-role="new"]').fill("온달고깃집");
  await row(/사진·파일 주문/).locator('select[data-role="client"]').selectOption({ label: "가람식당" });
  await row(/대출 상담/).locator('select[data-role="client"]').selectOption({ label: "주문 아님 — 차단 (더 받지 않음)" });
  await pc1.click("#kakao-assign-go");
  await hiddenSel(pc1, "#kakao-assign");
  await hiddenSel(pc1, "#kakao-in");
  const text = await pc1.inputValue("#orders");
  assert.match(text, /\[온달고깃집\] \[[^\]]+\]\n삼겹살 10kg\n---\n\[온달고깃집\] \[[^\]]+\]\n목살 5kg\n---\n/);
  assert.match(text, /\[가람식당 · 사진\] \[[^\]]+\]\n사진\n---\n/, "사진은 글 주문과 묶이지 않게 머리줄 이름을 달리해 넣는다(같은 거래처로 읽힌다)");
  assert.equal(await pc1.textContent("#nav-clients"), "2", "거래처는 가람식당·온달고깃집 둘뿐(사진용 이름은 표시이름으로 들어간다)");
  assert.ok(!text.includes("대출 상담"), "차단한 발신자의 글은 들어오지 않는다");
  assert.match(await pc1.textContent("#progress"), /받은 주문 3건을 가져왔습니다\. 1명을 차단했습니다/);
  // 사진 주문은 해석하지 않고 확인할 줄로 간다
  await pc1.click('[role="tab"][data-tab="queue"]');
  await pc1.waitForFunction(() => /사진 주문 — 내용을 보고 직접 입력/.test(document.querySelector('[data-panel="queue"]').textContent));
  // 차단한 발신자의 다음 글은 저장하지 않는다(식당이 아니므로 실패 답장)
  const n = stored();
  assert.deepEqual(await sendToChannel(skillUrl, "kakao-user-spam", "또 광고"), [200, FAILED]);
  assert.equal(stored(), n);
  // 설정의 발신자 목록: 지정된 거래처와 차단 표시. 차단을 풀 수 있다
  await pc1.click('#nav button[data-view="settings"]');
  await pc1.waitForFunction(() => document.querySelectorAll("#kakao-senders tbody tr").length === 4);
  const names = await pc1.locator('#kakao-senders tbody tr select[data-role="client"]').evaluateAll((els) => els.map((e) => e.value).sort());
  assert.deepEqual(names, ["", "가람식당", "가람식당", "온달고깃집"]);
  assert.equal(await pc1.locator("#kakao-senders tbody tr .badge.warn").count(), 1);
  await pc1.locator("#kakao-senders tbody tr", { hasText: "차단 풀기" }).locator('[data-role="block"]').click();
  await pc1.waitForFunction(() => document.querySelectorAll("#kakao-senders tbody tr .badge.warn").length === 0);
  assert.equal(admin("select count(*) from public.kakao_senders where blocked"), "0");
});

test("'가져감' 표시가 서버에 닿지 않아도 같은 주문이 두 번 들어오지 않는다 · 새로고침해도, 새 날을 시작해도", async () => {
  const TAKE = "**/rest/v1/rpc/kakao_take";
  const untaken = (body) => admin("select count(*) from public.kakao_messages where taken_at is null and body = :'b'", { b: body });
  // 앞 테스트에서 차단을 푼 광고 발신자의 글이 '받은 주문'에 다시 올라와 있다. 이 테스트는 자기가 보낸 글만 세도록 다시 차단해 둔다
  admin("update public.kakao_senders set blocked = true where sender_key = 'kakao-user-spam'");
  await pc1.click('#nav button[data-view="inbox"]');
  // ① 가져오는 순간 '가져감' 표시가 서버에 닿지 않는다(연결이 끊김) → 오늘 작업에는 들어갔지만 서버에는 표시가 없다
  await pc1.route(TAKE, (r) => r.abort());
  assert.deepEqual(await sendToChannel(skillUrl, "kakao-user-garam", "깻잎 2박스"), [200, DEFAULT_REPLY]);
  await poke(pc1);
  await visible(pc1, "#kakao-in");
  await pc1.click("#kakao-in-import");
  await pc1.waitForFunction(() => document.querySelector("#orders").value.includes("깻잎 2박스"));
  await hiddenSel(pc1, "#kakao-in");
  await until(() => /깻잎 2박스/.test(admin("select data->>'ordersText' from public.sessions")), "오늘 작업이 서버에 저장됨");
  assert.equal(untaken("깻잎 2박스"), "1", "서버에는 아직 '가져감' 표시가 없다");
  // ② 그대로 새로고침(밀린 표시를 화면이 잊는다): 저장된 오늘 작업에 이미 들어 있는 글이므로 다시 세지 않고 표시를 마저 남긴다
  await pc1.unroute(TAKE);
  await pc1.reload();
  await visible(pc1, "#view-inbox");
  await until(async () => { await poke(pc1); return untaken("깻잎 2박스") === "0"; }, "새로고침 뒤 '가져감' 표시");
  await poke(pc1);
  assert.equal(await pc1.isVisible("#kakao-in"), false, "이미 가져온 주문을 다시 '받은 주문'으로 세지 않는다");
  assert.equal((await pc1.inputValue("#orders")).split("깻잎 2박스").length, 2, "오늘 작업에 한 번만 들어 있다");
  // ③ 표시가 밀린 채 새 날을 시작한다: 어제 가져온 주문이 새 날에 '받은 주문'으로 다시 보이면 안 된다
  await pc1.route(TAKE, (r) => r.abort());
  assert.deepEqual(await sendToChannel(skillUrl, "kakao-user-garam", "고추 1kg"), [200, DEFAULT_REPLY]);
  await poke(pc1);
  await visible(pc1, "#kakao-in");
  await pc1.click("#kakao-in-import");
  await pc1.waitForFunction(() => document.querySelector("#orders").value.includes("고추 1kg"));
  await hiddenSel(pc1, "#kakao-in");
  assert.equal(untaken("고추 1kg"), "1");
  await pc1.click("#new-day");
  await pc1.click("#new-day");
  await pc1.waitForFunction(() => document.querySelector("#orders").value === "");
  await poke(pc1);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await pc1.isVisible("#kakao-in"), false, "표시가 밀려 있는 동안에도 새 날에 다시 세지 않는다");
  await pc1.unroute(TAKE);
  await until(async () => { await poke(pc1); return untaken("고추 1kg") === "0"; }, "새 날 시작 뒤 '가져감' 표시");
  await poke(pc1);
  assert.equal(await pc1.isVisible("#kakao-in"), false);
  assert.equal(await pc1.inputValue("#orders"), "", "어제 주문이 새 날의 오늘 작업에 다시 들어오지 않는다");
  await pc1.click('#nav button[data-view="settings"]');
  await visible(pc1, "#kakao-owner");
});

test("주소를 다시 만들면 예전 주소는 바로 못 쓴다 · 다시 열면 주소는 가려져 있다", async () => {
  const oldUrl = skillUrl;
  const shownBefore = await pc1.inputValue("#kakao-url");     // 앞 테스트에서 새로고침했으므로 가려진 주소(끝 네 글자)가 보인다
  await pc1.click("#kakao-rotate");
  assert.match(await pc1.textContent("#kakao-rotate"), /한 번 더/, "한 번 더 눌러야 한다");
  assert.equal(await pc1.inputValue("#kakao-url"), shownBefore, "한 번 누르면 아직 바뀌지 않는다");
  await pc1.click("#kakao-rotate");
  await pc1.waitForFunction((old) => /kakao-in\/[0-9a-f]{64}$/.test(document.querySelector("#kakao-url").value) && document.querySelector("#kakao-url").value !== old, oldUrl);
  skillUrl = await pc1.inputValue("#kakao-url");
  const n = stored();
  assert.deepEqual(await sendToChannel(oldUrl, "kakao-user-garam", "예전 주소로 온 글"), [200, FAILED]);
  assert.equal(stored(), n);
  assert.deepEqual(await sendToChannel(skillUrl, "kakao-user-garam", "새 주소로 온 글"), [200, DEFAULT_REPLY]);
  assert.equal(stored(), n + 1);
  // 새로고침하면 주소 전체는 다시 볼 수 없다(끝 네 글자만)
  const newToken = skillUrl.split("/").pop();
  await pc1.reload();
  await visible(pc1, "#kakao-owner");
  await pc1.waitForFunction(() => /kakao-in\/•+[0-9a-f]{4}$/.test(document.querySelector("#kakao-url").value));
  assert.ok((await pc1.inputValue("#kakao-url")).endsWith(newToken.slice(-4)));
  assert.equal(await pc1.isDisabled("#kakao-url-copy"), true);
  assert.ok(!(await pc1.content()).includes(newToken) && !(await pc1.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).includes(newToken));
  // 로그·화면 오류 확인: 수신 함수의 로그에는 사유 이름만 남는다
  if (!fn) for (const line of sb.kakaoLogs) assert.match(line, /^[a-z_]+$/);
  assert.deepEqual(pc1.errors, []);
  assert.deepEqual(pc2.errors, []);
});
