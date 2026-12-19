// 화면 통합 테스트(서버 모드): node --test tests/e2e/app.e2e.mjs
// 가짜 Supabase(tests/e2e/fake-supabase.mjs — 인증은 흉내, DB 는 진짜 PostgreSQL + 진짜 마이그레이션)를 띄우고
// 실제 브라우저(Playwright) 두 개로 "서로 다른 PC 의 두 사람"을 재현한다.
// 필요: PostgreSQL(psql), Playwright. 실제 Supabase·Claude API 에는 접속하지 않는다.
import test from "node:test";
import assert from "node:assert/strict";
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
  await pc2.waitForFunction(() => !document.querySelector("#view-org") || document.querySelector("#view-org").hidden);
  if (await pc2.isVisible("#view-onboard")) await pc2.click("#ob-default");
  await visible(pc2, "#view-inbox");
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

test("콘솔 오류 없음", () => {
  assert.deepEqual([...pc1.errors, ...pc2.errors], []);
});
