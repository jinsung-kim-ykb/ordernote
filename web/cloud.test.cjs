// 서버 저장(동기화) 테스트: node web/cloud.test.cjs
// 서버는 메모리 안의 가짜(supabase/migrations 의 save_workspace·save_session·touch_state 와 같은 규칙)로 대신한다.
// 진짜 SQL 의 같은 규칙은 tests/db.test.mjs 가, 화면까지 합친 흐름은 tests/e2e/app.e2e.mjs 가 확인한다.
const assert = require("assert");
const Store = require("./store.js");
const Cloud = require("./cloud.js");

const clone = (v) => JSON.parse(JSON.stringify(v));
function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), keys: () => [...m.keys()] };
}

/** 유통사 한 곳의 서버 상태. now 는 테스트가 직접 움직인다(편집 중 표시 90초 만료). */
class FakeServer {
  constructor() {
    this.ws = { version: 0, data: {} };
    this.sess = { version: 0, data: {}, editor: null };
    this.now = 1_000_000;
    this.members = new Map();
    this.calls = [];
  }
  editorActive() { const e = this.sess.editor; return e && this.now - e.at < 90_000 ? e : null; }
  /** 사용자 한 명의 한 창(브라우저 탭)이 쓰는 API. offline = true 면 모든 호출이 연결 오류. */
  api(userId, name) {
    this.members.set(userId, name);
    const srv = this;
    const net = { offline: false };
    const call = (fn) => async (...args) => {
      await null;
      if (net.offline) throw new Cloud.CloudError("network", "Failed to fetch", { network: true });
      if (!srv.members.has(userId)) throw new Cloud.CloudError("no_org", "no_org");
      srv.calls.push(fn.name);
      return clone(fn(...args));
    };
    const editorJson = () => { const e = srv.editorActive(); return e ? { user_id: e.userId, client: e.client, name: e.name, at: e.at } : null; };
    return {
      net,
      loadState: call(function loadState(w, s) { return { ...(w ? { workspace: { version: srv.ws.version, data: srv.ws.data } } : {}), ...(s ? { session: { version: srv.sess.version, data: srv.sess.data, editor: editorJson() } } : {}) }; }),
      saveWorkspace: call(function saveWorkspace(expected, data) {
        if (srv.ws.version !== expected) return { ok: false, reason: "conflict", version: srv.ws.version, data: srv.ws.data, updated_by_name: srv.ws.by };
        srv.ws = { version: expected + 1, data: clone(data), by: name };
        return { ok: true, version: srv.ws.version };
      }),
      saveSession: call(function saveSession(expected, data, client) {
        const e = srv.editorActive();
        if (e && !(e.userId === userId && e.client === client)) return { ok: false, reason: "not_editor", version: srv.sess.version, data: srv.sess.data, editor: editorJson() };
        if (srv.sess.version !== expected) return { ok: false, reason: "conflict", version: srv.sess.version, data: srv.sess.data, editor: editorJson() };
        srv.sess = { version: expected + 1, data: clone(data), editor: { userId, client, name, at: srv.now } };
        return { ok: true, version: srv.sess.version };
      }),
      touchState: call(function touchState(client, claim, force) {
        const e = srv.editorActive();
        let mine = !!e && e.userId === userId && e.client === client;
        if (mine || (claim && (!e || force))) { srv.sess.editor = { userId, client, name, at: srv.now }; mine = true; }
        return { member: true, workspace_version: srv.ws.version, session_version: srv.sess.version, editor: editorJson(), is_editor: mine };
      }),
      releaseSession: call(function releaseSession(client) { const e = srv.sess.editor; if (e && e.userId === userId && e.client === client) srv.sess.editor = null; return null; }),
    };
  }
}

/** 화면 한 개(브라우저 탭 하나). onRemote 로 받은 최신본을 화면의 작업공간으로 삼는다 — app.js 가 하는 일. */
function openTab(srv, { userId, name, clientId, storage = memStorage() }) {
  const tab = { ws: null, remotes: [], statuses: [], editorEvents: [], gone: null, storage, api: srv.api(userId, name) };
  tab.make = () => Cloud.createSync({
    api: tab.api, Store, orgId: "org-1", userId, clientId, storage, timers: false, now: () => srv.now,
    onRemote: (ws, info) => { tab.ws = ws; tab.remotes.push(info); },
    onStatus: (s) => tab.statuses.push(s.state),
    onEditor: (e) => tab.editorEvents.push(e),
    onGone: (e) => { tab.gone = e.code; },
  });
  tab.sync = tab.make();
  tab.start = async () => { const r = await tab.sync.start(); tab.ws = r.ws; return r; };
  tab.save = () => tab.sync.save(tab.ws);
  /** 새로고침: 같은 브라우저 저장소로 화면만 새로 연다. */
  tab.reload = async () => { tab.sync.stop(); tab.sync = tab.make(); return tab.start(); };
  return tab;
}
const item = (name) => Store.normalizeItem({ 품목코드: "", 품목명: name, 규격: "1단", 단위: "단" });

(async () => {
  // --- 1. 빈 서버에서 시작 → 저장하면 서버에 올라가고 버전이 오른다. 두 조각은 따로 저장된다
  const srv = new FakeServer();
  const A = openTab(srv, { userId: "u-a", name: "김대표", clientId: "tab-a" });
  const r0 = await A.start();
  assert.deepStrictEqual([r0.offline, r0.isEditor, r0.ws.settings.onboarded, r0.ws.items.length], [false, true, false, 0]);
  Store.addItem(A.ws, { 품목코드: "V001", 품목명: "대파", 단위: "단" });
  A.ws.settings.유통사명 = "새벽들유통"; A.ws.settings.onboarded = true;
  A.ws.settings.apiKey = "sk-ant-should-never-leave-the-browser"; A.ws.settings.rememberKey = true;
  A.ws.session.ordersText = "[가람식당] [2026-10-17 20:12]\n대파 2단";
  A.save();
  assert.strictEqual(A.sync.status().state, "saving");
  assert.ok(await A.sync.flush());
  assert.strictEqual(A.sync.status().state, "saved");
  assert.deepStrictEqual([srv.ws.version, srv.sess.version], [1, 1]);
  assert.strictEqual(srv.ws.data.items[0].품목명, "대파");
  assert.ok(!("session" in srv.ws.data), "오래 가는 데이터와 오늘 작업은 따로 저장");
  assert.strictEqual(srv.sess.data.ordersText, "[가람식당] [2026-10-17 20:12]\n대파 2단");
  assert.ok(!JSON.stringify([srv.ws.data, srv.sess.data, A.storage.getItem("ordernote.cloud.v1.org-1")]).includes("sk-ant"), "API 키는 서버에도 임시 저장에도 가지 않는다");
  // 오늘 작업만 바꾸면 오늘 작업만 올라간다
  srv.calls.length = 0;
  A.ws.session.ordersText += "\n양파 1망"; A.save(); await A.sync.flush();
  assert.deepStrictEqual(srv.calls, ["saveSession"]);
  assert.deepStrictEqual([srv.ws.version, srv.sess.version], [1, 2]);
  A.save(); await A.sync.flush();
  assert.deepStrictEqual(srv.calls, ["saveSession"], "바뀐 것이 없으면 올리지 않는다");

  // --- 2. 같은 유통사의 다른 사람(다른 PC)이 열면 같은 데이터가 보인다. A 가 편집 중이라 B 는 읽기 전용
  const B = openTab(srv, { userId: "u-b", name: "이담당", clientId: "tab-b" });
  const rb = await B.start();
  assert.deepStrictEqual([rb.isEditor, rb.editor.name, rb.ws.items[0].품목명, rb.ws.session.ordersText], [false, "김대표", "대파", A.ws.session.ordersText]);
  // 서버에서 읽은 값도 migrate 를 거친다: 모르는 키는 버려지고 형식이 맞지 않는 값은 고쳐진다
  srv.ws.data.evil = "<script>"; srv.ws.data.items.push({ 품목명: "" }, "not-an-object"); srv.ws.version++;
  await B.sync.poll();
  assert.ok(!("evil" in B.ws) && B.ws.items.length === 1, "서버 데이터도 migrate 로 다시 만든다");
  assert.deepStrictEqual(B.remotes.pop(), { workspace: true, session: false, reason: "remote" });
  await A.sync.poll();
  // 읽기 전용인 B 가 화면에서 오늘 작업을 건드려도 서버로 가지 않는다
  B.ws.session.ordersText = "B 가 몰래 고침"; B.save(); await B.sync.flush();
  assert.strictEqual(srv.sess.data.ordersText, A.ws.session.ordersText);
  // A 가 오늘 작업을 고치면 B 화면이 따라온다
  A.ws.session.resolutions["가람식당|2026-10-17 20:12#x"] = { code: "V001", qty: 2, learned: false }; A.save(); await A.sync.flush();
  await B.sync.poll();
  assert.deepStrictEqual(B.remotes.pop(), { workspace: false, session: true, reason: "remote" });
  assert.strictEqual(B.ws.session.ordersText, A.ws.session.ordersText);
  assert.ok(B.ws.session.resolutions["가람식당|2026-10-17 20:12#x"]);

  // --- 3. 버전 충돌: 두 사람이 같은 버전을 보고 품목 사전을 각자 고친다 → 늦은 쪽은 거부되고, 아무 것도 말없이 사라지지 않는다
  Store.addItem(A.ws, { 품목코드: "V002", 품목명: "양파", 단위: "망" });
  Store.addItem(B.ws, { 품목코드: "V003", 품목명: "깐마늘", 단위: "kg" });
  A.save(); B.save();
  await A.sync.flush();                                  // A 가 먼저 올라간다
  const vAfterA = srv.ws.version;
  await B.sync.flush();                                  // B 는 거부된다
  assert.strictEqual(srv.ws.version, vAfterA, "거부된 저장은 서버를 바꾸지 않는다");
  assert.deepStrictEqual(srv.ws.data.items.map((i) => i.품목명), ["대파", "양파"], "먼저 저장한 A 의 작업이 그대로");
  assert.deepStrictEqual(B.remotes.pop(), { workspace: true, session: false, reason: "conflict" });
  assert.deepStrictEqual(B.ws.items.map((i) => i.품목명), ["대파", "양파"], "B 화면은 최신본으로 다시 불러온다");
  assert.strictEqual(B.sync.status().state, "conflict");
  assert.strictEqual(B.sync.status().conflict.by, "김대표");
  const kept = B.sync.getConflict();
  assert.deepStrictEqual(kept.rejected, ["workspace"]);
  assert.deepStrictEqual(kept.ws.items.map((i) => i.품목명), ["대파", "깐마늘"], "거부된 B 의 변경분은 따로 보관되어 꺼낼 수 있다");
  assert.ok(Store.importJson(Store.exportJson(kept.ws)).items.length === 2, "보관분은 백업 파일로 내보낼 수 있는 온전한 작업공간");
  // 최신본 위에서 다시 고치면 저장된다
  Store.addItem(B.ws, { 품목코드: "V003", 품목명: "깐마늘", 단위: "kg" }); B.save(); assert.ok(await B.sync.flush());
  assert.deepStrictEqual(srv.ws.data.items.map((i) => i.품목명), ["대파", "양파", "깐마늘"]);
  B.sync.clearConflict();
  assert.strictEqual(B.sync.getConflict(), null);
  await A.sync.poll();
  assert.deepStrictEqual(A.ws.items.map((i) => i.품목명), ["대파", "양파", "깐마늘"], "A 화면에도 B 의 품목이 들어온다(고치던 것이 없을 때)");
  // 고치던 중에 남의 저장이 들어오면 내 것을 덮지 않는다 — 올릴 때 충돌로 가려진다
  A.ws.items[0].별칭.push("파"); A.save();
  B.ws.items[1].별칭.push("양파망"); B.save(); await B.sync.flush();
  await A.sync.poll();                                   // A 는 고치던 중: 최신본을 받지 않고 올려 보다가 거부된다
  assert.deepStrictEqual(A.remotes.pop(), { workspace: true, session: false, reason: "conflict" });
  assert.deepStrictEqual(A.sync.getConflict().ws.items[0].별칭, ["파"]);
  assert.deepStrictEqual(srv.ws.data.items[1].별칭, ["양파망"]);
  A.sync.clearConflict();

  // --- 4. 편집 중 표시와 넘겨받기
  assert.deepStrictEqual([A.sync.isEditor, B.sync.isEditor, B.sync.editor.name], [true, false, "김대표"]);
  await B.sync.takeOver();                               // "내가 이어서 하기"
  assert.deepStrictEqual([B.sync.isEditor, B.editorEvents.pop().isEditor], [true, true]);
  A.ws.session.ordersText += "\nA 가 넘겨준 줄 모르고 더 적음"; A.save(); await A.sync.flush();
  assert.strictEqual(A.sync.isEditor, false, "넘겨준 쪽은 읽기 전용이 된다");
  assert.deepStrictEqual(A.remotes.pop(), { workspace: false, session: true, reason: "not_editor" });
  assert.deepStrictEqual(A.editorEvents.pop(), { isEditor: false, editor: { user_id: "u-b", client: "tab-b", name: "이담당", at: srv.now } });
  assert.ok(!srv.sess.data.ordersText.includes("넘겨준 줄 모르고"), "넘겨받은 뒤 옛 편집자의 저장은 서버에 들어가지 않는다");
  assert.ok(A.sync.getConflict().ws.session.ordersText.includes("넘겨준 줄 모르고"), "그 변경분도 보관된다");
  A.sync.clearConflict();
  B.ws.session.ordersText += "\n상추 1박스"; B.save(); await B.sync.flush();
  await A.sync.poll();
  assert.ok(A.ws.session.ordersText.endsWith("상추 1박스"));
  // 같은 사람의 다른 창도 편집자가 아니다
  const A2 = openTab(srv, { userId: "u-a", name: "김대표", clientId: "tab-a-2" });
  assert.strictEqual((await A2.start()).isEditor, false);
  A2.sync.stop();
  // 편집자가 나가면(해제) 보고 있던 사람이 다음 확인 때 편집자가 된다
  await B.sync.release();
  await A.sync.poll();
  assert.strictEqual(A.sync.isEditor, true);
  // 소식이 90초 넘게 끊긴 편집자는 편집 중이 아닌 것으로 본다
  srv.now += 91_000;
  await B.sync.poll();
  assert.strictEqual(B.sync.isEditor, true);
  await A.sync.poll();
  assert.strictEqual(A.sync.isEditor, false);

  // --- 5. 오프라인: 끊겨도 계속 일하고(이 브라우저에 임시 저장), 다시 연결되면 올라간다. 새로고침해도 남는다
  const vS = srv.sess.version, vW = srv.ws.version;
  B.api.net.offline = true;
  B.ws.session.ordersText += "\n(오프라인) 무 3개"; Store.addItem(B.ws, { 품목코드: "V009", 품목명: "무", 단위: "개" });
  B.save(); await B.sync.flush();
  assert.strictEqual(B.sync.status().state, "offline");
  assert.strictEqual(B.sync.status().pending, true);
  assert.deepStrictEqual([srv.sess.version, srv.ws.version], [vS, vW]);
  const rOff = await B.reload();                         // 끊긴 채로 새로고침
  assert.deepStrictEqual([rOff.offline, rOff.isEditor], [true, true]);
  assert.ok(rOff.ws.session.ordersText.endsWith("(오프라인) 무 3개") && rOff.ws.items.some((i) => i.품목명 === "무"), "임시 저장에서 되살아난다");
  B.ws.session.ordersText += "\n(오프라인) 배추 2포기"; B.save();
  B.api.net.offline = false;                             // 다시 연결
  await B.sync.poll();
  assert.strictEqual(B.sync.status().state, "saved");
  assert.deepStrictEqual([srv.sess.version, srv.ws.version], [vS + 1, vW + 1]);
  assert.ok(srv.sess.data.ordersText.endsWith("(오프라인) 배추 2포기") && srv.ws.data.items.some((i) => i.품목명 === "무"));
  assert.strictEqual(B.sync.getConflict(), null);

  // --- 6. 오프라인인 동안 다른 사람이 이어받아 저장했다면: 돌아왔을 때 덮어쓰지 않고, 내 것은 보관한다
  B.api.net.offline = true;
  B.ws.session.ordersText += "\n(오프라인) B 혼자 적은 줄"; B.save(); await B.sync.flush();
  srv.now += 91_000;                                     // B 의 편집 중 표시가 만료
  await A.sync.poll();
  assert.strictEqual(A.sync.isEditor, true);
  A.ws.session.ordersText += "\nA 가 이어서 적은 줄"; A.save(); await A.sync.flush();
  B.api.net.offline = false;
  await B.reload();
  assert.strictEqual(B.sync.isEditor, false);
  assert.ok(srv.sess.data.ordersText.endsWith("A 가 이어서 적은 줄"), "A 의 작업이 그대로");
  assert.ok(B.ws.session.ordersText.endsWith("A 가 이어서 적은 줄"), "B 화면은 최신본");
  assert.ok(B.sync.getConflict().ws.session.ordersText.endsWith("B 혼자 적은 줄"), "B 의 오프라인 작업은 보관");
  assert.deepStrictEqual(B.sync.getConflict().rejected, ["session"]);

  // --- 7. 처음 여는 브라우저가 서버에 닿지 못하면 열 수 없다(임시 저장도 없으므로). 내보내진 직원은 더 저장하지 못한다
  const C = openTab(srv, { userId: "u-c", name: "새사람", clientId: "tab-c" });
  C.api.net.offline = true;
  await assert.rejects(() => C.start(), (e) => e.network === true);
  srv.members.delete("u-b");
  await B.sync.poll();
  assert.strictEqual(B.gone, "no_org");
  // 다른 사용자의 임시 저장은 쓰지 않는다(공용 PC)
  const D = openTab(srv, { userId: "u-a", name: "김대표", clientId: "tab-d", storage: B.storage });
  D.api.net.offline = true;
  await assert.rejects(() => D.start(), (e) => e.network === true);
  // 탈퇴 시 임시 저장 지우기
  A.sync.forget();
  assert.deepStrictEqual(A.storage.keys(), []);

  console.log("cloud sync tests OK");
})().catch((e) => { console.error(e); process.exit(1); });
