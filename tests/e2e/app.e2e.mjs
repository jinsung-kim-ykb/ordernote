// 화면 통합 테스트(서버 모드): node --test tests/e2e/app.e2e.mjs
// 가짜 Supabase(tests/e2e/fake-supabase.mjs — 인증은 흉내, DB 는 진짜 PostgreSQL + 진짜 마이그레이션)를 띄우고
// 실제 브라우저(Playwright) 두 개로 "서로 다른 PC 의 두 사람"을 재현한다.
// 필요: PostgreSQL(psql), Playwright. 실제 Supabase·Claude API 에는 접속하지 않는다.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { startFakeSupabase } from "./fake-supabase.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const sb = await startFakeSupabase();
const browser = await chromium.launch();
test.after(async () => { await browser.close(); await sb.stop(); });

/** 새 브라우저(다른 PC). 콘솔 오류는 모아 두었다가 테스트 끝에 확인한다. */
async function newPc(label) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "ko-KR" });
  const page = await context.newPage();
  page.errors = [];
  page.on("pageerror", (e) => page.errors.push(`${label}: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|net::ERR_/.test(m.text())) page.errors.push(`${label} console: ${m.text()}`); });
  return page;
}
const visible = (page, sel) => page.waitForSelector(sel, { state: "visible", timeout: 10000 });
async function signUp(page, { name, email, password = "password-1234" }) {
  await visible(page, "#view-auth");
  if (await page.isVisible("#auth-to-signup")) await page.click("#auth-to-signup");
  await page.fill("#auth-name", name);
  await page.fill("#auth-email", email);
  await page.fill("#auth-pw", password);
  await page.check("#auth-agree");
  await page.click("#auth-submit");
}
async function logIn(page, email, password = "password-1234") {
  await visible(page, "#view-auth");
  await page.fill("#auth-email", email);
  await page.fill("#auth-pw", password);
  await page.click("#auth-submit");
}

const pc1 = await newPc("PC1"), pc2 = await newPc("PC2");
let inviteCode = "";

test("서버 설정이 있으면 로그인 화면부터 뜬다 · 약관 동의 없이는 가입할 수 없다", async () => {
  await pc1.goto(sb.url);
  await visible(pc1, "#view-auth");
  assert.equal(await pc1.textContent("#auth-title"), "로그인");
  assert.equal(await pc1.isVisible("#nav"), false);
  await pc1.click("#auth-to-signup");
  await pc1.fill("#auth-name", "김대표");
  await pc1.fill("#auth-email", "owner@saebyeok.test");
  await pc1.fill("#auth-pw", "short");
  await pc1.click("#auth-submit");
  assert.match(await pc1.textContent("#auth-msg"), /8자 이상/);
  await pc1.fill("#auth-pw", "password-1234");
  await pc1.click("#auth-submit");
  assert.match(await pc1.textContent("#auth-msg"), /동의해야/);
  assert.equal(await pc1.locator('#auth-agree-wrap a[href="web/legal/terms.html"]').count(), 1);
  assert.equal(await pc1.locator('#auth-agree-wrap a[href="web/legal/privacy.html"]').count(), 1);
});

test("가입 → 유통사 만들기 → 초대 코드 만들기 (계정 1)", async () => {
  await signUp(pc1, { name: "김대표", email: "owner@saebyeok.test" });
  await visible(pc1, "#view-org");
  assert.equal(await pc1.textContent("#org-email"), "owner@saebyeok.test");
  assert.equal(await pc1.inputValue("#org-myname"), "김대표");
  await pc1.click("#org-create");
  assert.match(await pc1.textContent("#error"), /유통사 이름/);
  await pc1.fill("#org-name", "새벽들유통");
  await pc1.click("#org-create");
  await visible(pc1, "#view-onboard");
  await pc1.click("#ob-default");
  await visible(pc1, "#view-inbox");
  await pc1.click('#nav button[data-view="settings"]');
  await visible(pc1, "#account-card");
  await pc1.waitForFunction(() => document.querySelectorAll("#team-list tbody tr").length === 1);
  assert.match(await pc1.textContent("#acct-info"), /owner@saebyeok\.test · 대표 · 새벽들유통/);
  assert.equal(await pc1.isVisible("#delete-box"), true);
  assert.equal(await pc1.isVisible("#leave-box"), false);
  await pc1.click("#invite-create");
  await visible(pc1, "#invite-list .invite-code");
  inviteCode = (await pc1.textContent("#invite-list .invite-code")).trim();
  assert.match(inviteCode, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
});

test("초대 링크로 가입 → 합류 (계정 2, 다른 PC) · 직원은 초대·삭제를 못 한다", async () => {
  await pc2.goto(`${sb.url}/?invite=${inviteCode}`);
  await visible(pc2, "#view-auth");
  assert.equal(await pc2.textContent("#auth-title"), "가입하기");
  assert.ok((await pc2.textContent("#auth-msg")).includes(inviteCode));
  assert.ok(!pc2.url().includes("invite="), "초대 코드는 주소에서 지운다");
  await signUp(pc2, { name: "이담당", email: "staff@saebyeok.test" });
  await visible(pc2, "#view-org");
  assert.equal(await pc2.inputValue("#org-code"), inviteCode);
  await pc2.click("#org-join");
  await visible(pc2, "#view-inbox");            // 시작 화면 없이 바로: 대표가 만든 작업공간이 서버에 있다
  await pc2.click('#nav button[data-view="settings"]');
  await pc2.waitForFunction(() => document.querySelectorAll("#team-list tbody tr").length === 2);
  assert.match(await pc2.textContent("#acct-info"), /staff@saebyeok\.test · 담당자 · 새벽들유통/);
  assert.equal(await pc2.isVisible("#invite-box"), false);
  assert.equal(await pc2.isVisible("#delete-box"), false);
  assert.equal(await pc2.isVisible("#leave-box"), true);
  assert.equal(await pc2.locator("#team-list [data-remove]").count(), 0);
  // 대표 화면에는 두 사람이 보이고 직원을 내보낼 수 있다. 쓴 초대 코드는 목록에서 사라진다
  await pc1.click('#nav button[data-view="inbox"]');
  await pc1.click('#nav button[data-view="settings"]');
  await pc1.waitForFunction(() => document.querySelectorAll("#team-list tbody tr").length === 2);
  assert.deepEqual(await pc1.locator("#team-list tbody tr td:first-child").allTextContents().then((a) => a.map((t) => t.replace(/\s+/g, " ").trim())), ["김대표 나", "이담당"]);
  assert.equal(await pc1.locator("#team-list [data-remove]").count(), 1);
  assert.equal(await pc1.locator("#invite-list .invite-code").count(), 0);
  // 같은 코드를 다시 쓰면 거절된다(1회용)
  const pc3 = await newPc("PC3");
  await pc3.goto(`${sb.url}/?invite=${inviteCode}`);
  await signUp(pc3, { name: "박손님", email: "other@else.test" });
  await visible(pc3, "#view-org");
  await pc3.click("#org-join");
  await pc3.waitForFunction(() => /이미 사용한 초대 코드/.test(document.querySelector("#error").textContent));
  assert.deepEqual(pc3.errors, []);
  await pc3.context().close();
});

test("로그아웃 · 잘못된 비밀번호 · 다시 로그인 · 비밀번호 재설정 · 이메일 확인", async () => {
  await pc2.click("#acct-logout");
  await visible(pc2, "#view-auth");
  assert.equal(await pc2.isVisible("#nav"), false);
  await logIn(pc2, "staff@saebyeok.test", "wrong-password");
  await pc2.waitForFunction(() => /맞지 않습니다/.test(document.querySelector("#auth-msg").textContent));
  // 재설정 메일 → 링크 → 새 비밀번호
  await pc2.click("#auth-to-reset");
  await pc2.fill("#auth-email", "staff@saebyeok.test");
  await pc2.click("#auth-submit");
  await pc2.waitForFunction(() => /재설정 메일을 보냈습니다/.test(document.querySelector("#auth-msg").textContent));
  await pc2.goto("about:blank");
  await pc2.goto(sb.recoveryLink("staff@saebyeok.test"));
  await pc2.waitForFunction(() => document.querySelector("#auth-title")?.textContent === "새 비밀번호 정하기");
  await pc2.fill("#auth-pw", "new-password-5678");
  await pc2.click("#auth-submit");
  await visible(pc2, "#view-inbox");
  assert.ok(!pc2.url().includes("access_token"), "토큰은 주소에 남지 않는다");
  await pc2.click('#nav button[data-view="settings"]');
  await pc2.click("#acct-logout");
  await logIn(pc2, "staff@saebyeok.test", "new-password-5678");
  await visible(pc2, "#view-inbox");
  // 새로고침해도 로그인이 유지된다
  await pc2.reload();
  await visible(pc2, "#view-inbox");
  // 이메일 확인이 켜져 있으면: 가입 직후에는 못 들어가고, 확인 뒤 로그인된다
  sb.setAutoconfirm(false);
  const pc4 = await newPc("PC4");
  await pc4.goto(sb.url);
  await signUp(pc4, { name: "최확인", email: "confirm@new.test" });
  await pc4.waitForFunction(() => /확인 메일을 보냈습니다/.test(document.querySelector("#auth-msg").textContent));
  await pc4.click("#auth-to-login");
  await logIn(pc4, "confirm@new.test");
  await pc4.waitForFunction(() => /이메일 확인이 아직/.test(document.querySelector("#auth-msg").textContent));
  sb.confirmEmail("confirm@new.test");
  await pc4.click("#auth-submit");
  await visible(pc4, "#view-org");
  sb.setAutoconfirm(true);
  assert.deepEqual(pc4.errors, []);
  await pc4.context().close();
});

// ---------------------------------------------------------------- 서버 저장 · 충돌 · 오프라인 · 편집 중 표시
const today = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; })();
/** 서버와 바로 맞추게 한다(화면으로 돌아왔을 때와 같은 신호). 평소에는 5~15초마다 저절로 확인한다. */
const poke = (page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
const waitStatus = (page, re) => page.waitForFunction((src) => new RegExp(src).test(document.querySelector("#sync-status").textContent), re.source, { timeout: 15000 });
const serverJson = (table, expr) => sb.db.admin(`select ${expr} from public.${table} limit 1`);
/** 서버(DB)에 그 내용이 실제로 저장될 때까지 기다린다. */
async function waitServer(table, expr, re) {
  for (let i = 0; i < 100; i++) { if (re.test(serverJson(table, expr))) return; await new Promise((r) => setTimeout(r, 150)); }
  assert.fail(`서버에 저장되지 않음: ${table} ${expr} ~ ${re} (지금 값: ${String(serverJson(table, expr)).slice(0, 200)})`);
}
const waitText = (page, sel, text) => page.waitForFunction(([s, t]) => document.querySelector(s).textContent === t, [sel, text], { timeout: 15000 });

test("같은 유통사의 두 계정이 서로 다른 브라우저에서 같은 품목 사전·오늘 작업을 본다", async () => {
  // PC2 는 온보딩 없이 PC1 이 만든 품목 사전을 바로 본다
  assert.equal(await pc2.textContent("#nav-items"), await pc1.textContent("#nav-items"));
  assert.match(await pc1.textContent("#ws-name"), /새벽들유통/, "유통사 이름이 확인서 이름의 기본값");
  // PC1(먼저 연 사람 = 편집자)이 주문을 붙여넣는다
  await pc1.click('#nav button[data-view="inbox"]');
  assert.equal(await pc1.isVisible("#lock-banner"), false);
  await pc1.fill("#orders", `[가람식당] [${today} 20:12]\n대파 2단, 양파 1망\n---\n`);
  await pc1.click("#run");
  await visible(pc1, "#results");
  await waitServer("sessions", "data->>'ordersText'", /대파 2단/);
  await waitStatus(pc1, /^저장됨/);
  assert.equal(serverJson("workspaces", "data ? 'session'"), "f", "오늘 작업은 오래 가는 데이터와 따로 저장");
  // PC2: 같은 주문과 결과가 보인다. 누가 편집 중인지 뜨고 읽기 전용이다
  await poke(pc2);
  await pc2.waitForFunction(() => document.querySelector("#orders").value.includes("대파 2단"));
  await visible(pc2, "#results");
  await waitText(pc2, "#k-orders", "1건");
  assert.match(await pc2.textContent("#lock-text"), /김대표님이 오늘 작업을 편집 중/);
  assert.equal(await pc2.getAttribute("#orders", "readonly"), "");
  assert.equal(await pc2.isVisible("#run"), false);
  assert.equal(await pc2.isVisible("#confirm-day"), false);
  assert.equal(await pc2.isVisible("#dl-xlsx"), true, "보기·내려받기는 된다");
  // 품목 사전은 누구나 고칠 수 있고, 고치면 상대 화면에 들어온다
  await pc2.click('#nav button[data-view="items"]');
  const before = Number(await pc2.textContent("#nav-items"));
  await pc2.click("#items-add");
  await pc2.keyboard.type("테스트품목");
  await pc2.keyboard.press("Tab");
  await waitServer("workspaces", "data->'items'->-1->>'품목명'", /테스트품목/);
  await poke(pc1);
  await pc1.waitForFunction((n) => Number(document.querySelector("#nav-items").textContent) === n, before + 1);
  assert.match(serverJson("workspaces", "data->'items'->-1->>'품목명'"), /테스트품목/);
});

test("두 곳에서 동시에 저장해도 한쪽 작업이 말없이 사라지지 않는다 (버전 충돌)", async () => {
  await pc1.click('#nav button[data-view="items"]');
  await pc1.waitForSelector('#items-table tbody tr input[data-f="별칭"]');
  const edit = (page, value) => page.evaluate((v) => {
    const inp = document.querySelector('#items-table tbody tr input[data-f="별칭"]');
    inp.value = v; inp.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
  const v0 = Number(serverJson("workspaces", "version"));
  await Promise.all([edit(pc1, "피씨1이고침"), edit(pc2, "피씨2가고침")]);       // 같은 순간에 같은 버전을 보고 각자 고친다
  await Promise.race([visible(pc1, "#conflict-banner"), visible(pc2, "#conflict-banner")]);
  await pc1.waitForTimeout(1500);
  const [c1, c2] = [await pc1.isVisible("#conflict-banner"), await pc2.isVisible("#conflict-banner")];
  assert.notEqual(c1, c2, "정확히 한쪽만 거부된다");
  const [winner, loser, won, lost] = c1 ? [pc2, pc1, "피씨2가고침", "피씨1이고침"] : [pc1, pc2, "피씨1이고침", "피씨2가고침"];
  assert.equal(Number(serverJson("workspaces", "version")), v0 + 1, "서버에는 한 번만 저장됐다");
  assert.equal(serverJson("workspaces", "data->'items'->0->'별칭'->>0"), won, "먼저 도착한 쪽의 작업이 그대로 있다");
  // 늦은 쪽: 알림이 뜨고, 화면은 최신본으로 바뀌고, 내 변경분은 파일로 꺼낼 수 있다
  assert.match(await loser.textContent("#conflict-text"), /먼저 저장해서 최신본을 다시 불러왔습니다.*보관/);
  assert.equal(await loser.inputValue('#items-table tbody tr input[data-f="별칭"]'), won);
  const [download] = await Promise.all([loser.waitForEvent("download"), loser.click("#conflict-download")]);
  const kept = JSON.parse(fs.readFileSync(await download.path(), "utf8"));
  assert.deepEqual(kept.items[0].별칭, [lost], "거부된 쪽의 변경분이 보관 파일에 들어 있다");
  await loser.click("#conflict-dismiss"); await loser.click("#conflict-dismiss");
  assert.equal(await loser.isVisible("#conflict-banner"), false);
  // 이긴 쪽은 아무 일 없이 자기 값 그대로
  await poke(winner);
  await winner.waitForTimeout(500);
  assert.equal(await winner.inputValue('#items-table tbody tr input[data-f="별칭"]'), won);
  assert.equal(await winner.isVisible("#conflict-banner"), false);
});

test("서버에 닿지 않아도 계속 일하고, 다시 연결되면 올라간다 (새로고침해도 남는다)", async () => {
  const API = /\/(rest|auth|functions)\/v1\//;
  await pc1.click('#nav button[data-view="inbox"]');
  await pc1.route(API, (r) => r.abort());                                    // 서버가 안 닿는 상황
  const text = (await pc1.inputValue("#orders")).trimEnd() + `\n[온달고깃집] [${today} 20:30]\n대파 5단\n---\n`;
  await pc1.fill("#orders", text);
  await waitStatus(pc1, /오프라인 — 연결되면 올립니다/);
  assert.doesNotMatch(serverJson("sessions", "data->>'ordersText'"), /온달고깃집/);
  await pc1.reload();                                                         // 끊긴 채로 새로고침: 이 브라우저의 임시 저장으로 열린다
  await visible(pc1, "#view-inbox");
  assert.match(await pc1.inputValue("#orders"), /온달고깃집/);
  await waitStatus(pc1, /오프라인/);
  await pc1.unroute(API);                                                     // 다시 연결
  await poke(pc1);
  await waitServer("sessions", "data->>'ordersText'", /온달고깃집/);
  await waitStatus(pc1, /^저장됨/);
  assert.equal(await pc1.isVisible("#conflict-banner"), false);
  await pc2.click('#nav button[data-view="inbox"]');
  await poke(pc2);
  await pc2.waitForFunction(() => document.querySelector("#orders").value.includes("온달고깃집"));
});

test("편집 중 표시: 읽기 전용으로 열리고 '내가 이어서 하기'로 넘겨받는다", async () => {
  await visible(pc2, "#lock-banner");
  await pc2.click("#lock-take");
  await pc2.waitForFunction(() => document.querySelector("#lock-banner").hidden);
  assert.equal(await pc2.getAttribute("#orders", "readonly"), null);
  assert.equal(await pc2.isVisible("#run"), true);
  // 넘겨준 쪽(PC1)은 읽기 전용이 되고 누가 가져갔는지 보인다
  await poke(pc1);
  await visible(pc1, "#lock-banner");
  assert.match(await pc1.textContent("#lock-text"), /이담당님이 오늘 작업을 편집 중/);
  assert.equal(await pc1.getAttribute("#orders", "readonly"), "");
  // 이제 PC2 가 고치면 PC1 에 보인다
  await pc2.fill("#orders", (await pc2.inputValue("#orders")).trimEnd() + `\n[봄내닭갈비] [${today} 21:00]\n양파 3망\n---\n`);
  await waitServer("sessions", "data->>'ordersText'", /봄내닭갈비/);
  await poke(pc1);
  await pc1.waitForFunction(() => document.querySelector("#orders").value.includes("봄내닭갈비"));
  await waitText(pc1, "#k-orders", "3건");
  // 같은 계정으로 연 다른 창도 읽기 전용이다
  const tab2 = await pc2.context().newPage();
  await tab2.goto(sb.url);
  await visible(tab2, "#lock-banner");
  assert.match(await tab2.textContent("#lock-text"), /내가 다른 창/);
  await tab2.close();
});

test("콘솔 오류 없음", () => {
  assert.deepEqual([...pc1.errors, ...pc2.errors], []);
});
