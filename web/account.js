// 서버 모드 화면 로직: 로그인·가입·비밀번호 재설정, 유통사 만들기·초대 코드 합류, 직원 관리, 탈퇴.
// web/config.js 에 Supabase 주소가 있을 때만 app.js 가 이 파일을 불러온다(없으면 지금까지처럼 서버 없이 동작).
// 화면에 넣는 글은 전부 esc() 를 거친다.
const Cloud = window.OrderNoteCloud;
const INVITE_KEY = "ordernote.invite";

function loadScriptOnce(src, isLoaded) {
  return new Promise((resolve, reject) => {
    if (isLoaded()) return resolve();
    const s = document.createElement("script");
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error(`${src} 불러오기 실패`));
    document.head.appendChild(s);
  });
}

/** 두 번 눌러야 실행되는 위험한 버튼(5초 안에 한 번 더). */
function armed(btn, label, fn) {
  const original = btn.textContent;
  let timer = null;
  btn.addEventListener("click", async () => {
    if (!timer) {
      btn.textContent = label;
      timer = setTimeout(() => { timer = null; btn.textContent = original; }, 5000);
      return;
    }
    clearTimeout(timer); timer = null; btn.textContent = original;
    btn.disabled = true;
    try { await fn(); } finally { btn.disabled = false; }
  });
}

export async function initServer(app) {
  const { $, esc, state, CONFIG, showView, showError } = app;
  const here = () => location.origin + location.pathname;

  // 초대 링크(?invite=코드)로 들어왔으면 코드를 기억해 두고 주소에서는 지운다(가입·메일 확인을 거쳐도 남도록).
  const params = new URLSearchParams(location.search);
  if (params.get("invite")) {
    try { localStorage.setItem(INVITE_KEY, params.get("invite").slice(0, 20)); } catch { /* ignore */ }
    params.delete("invite");
    try { history.replaceState(null, "", location.pathname + (params.toString() ? `?${params}` : "") + location.hash); } catch { /* ignore */ }
  }
  const pendingInvite = () => { try { return localStorage.getItem(INVITE_KEY) || ""; } catch { return ""; } };
  const clearInvite = () => { try { localStorage.removeItem(INVITE_KEY); } catch { /* ignore */ } };

  const wantsRecovery = /(^|[#&])type=recovery(&|$)/.test(location.hash);   // 비밀번호 재설정 메일의 링크로 들어온 경우
  await loadScriptOnce(CONFIG.supabaseJs || "web/vendor/supabase.js", () => !!window.supabase?.createClient);
  const sb = window.supabase.createClient(CONFIG.supabaseUrl, CONFIG.supabaseKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: "implicit", storageKey: "ordernote.auth" },
  });
  const api = Cloud.createApi(sb);
  const server = { api, me: null, user: null, inApp: false, sync: null };
  state.server = server;                       // 작업공간을 열기 전에 걸어 둔다(여는 중의 저장도 서버 쪽으로 가게)
  let recovering = wantsRecovery;

  // 이 창(탭)의 이름. 새로고침해도 같은 창이면 편집자 자리를 유지한다.
  const clientId = (() => {
    const make = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    try { const k = "ordernote.client"; let v = sessionStorage.getItem(k); if (!v) { v = make(); sessionStorage.setItem(k, v); } return v; } catch { return make(); }
  })();
  server.clientId = clientId;
  // 카카오톡 채널로 받은 주문(가져오기·발신자 지정·수신 설정). 없어도 나머지는 그대로 동작한다.
  try { const { createInbound } = await import("./inbound-ui.js"); server.inbound = createInbound(app, server); }
  catch { server.inbound = null; }
  // 이카운트에 직접 입력(연결 설정·보내기 미리보기·전송 이력). 없어도 나머지는 그대로 동작한다.
  try { const { createEcountUi } = await import("./ecount-ui.js"); server.ecount = createEcountUi(app, server); }
  catch { server.ecount = null; }
  // 확인서를 알림톡으로 보내기(연결 설정·시험 발송·미리보기·발송 이력). 없어도 나머지는 그대로 동작한다.
  try { const { createNotifyUi } = await import("./notify-ui.js"); server.notify = createNotifyUi(app, server); }
  catch { server.notify = null; }
  const safeStorage = (() => { try { localStorage.getItem("x"); return localStorage; } catch { return null; } })();
  // 마지막으로 연 유통사(이름·역할). 인터넷이 끊긴 채로 열었을 때 임시 저장을 찾는 데 쓴다. 비밀값은 없다.
  const LAST_KEY = "ordernote.cloud.last";
  const rememberContext = (me) => { try { localStorage.setItem(LAST_KEY, JSON.stringify(me)); } catch { /* ignore */ } };
  const lastContext = () => { try { const v = JSON.parse(localStorage.getItem(LAST_KEY) || "null"); return v && v.org && v.user_id ? v : null; } catch { return null; } };
  const forgetContext = () => { try { localStorage.removeItem(LAST_KEY); } catch { /* ignore */ } };

  // ------------------------------------------------------------ 로그인 화면
  let authMode = "login";
  const AUTH = {
    login: { title: "로그인", submit: "로그인", fields: ["email", "pw"], pw: "current-password" },
    signup: { title: "가입하기", submit: "가입하기", fields: ["name", "email", "pw", "agree"], pw: "new-password" },
    reset: { title: "비밀번호 재설정", submit: "재설정 메일 보내기", fields: ["email"] },
    newpw: { title: "새 비밀번호 정하기", submit: "비밀번호 바꾸기", fields: ["pw"], pw: "new-password" },
    sent: { title: "메일을 확인해 주세요", fields: [] },
    wait: { title: "오더노트", fields: [] },
    retry: { title: "서버에 연결하지 못했습니다", submit: "다시 시도", fields: [] },
  };
  function setAuthMode(mode, msg = "") {
    authMode = mode;
    const m = AUTH[mode];
    $("#auth-title").textContent = m.title;
    $("#auth-msg").textContent = msg;
    $("#auth-name-wrap").hidden = !m.fields.includes("name");
    $("#auth-email-wrap").hidden = !m.fields.includes("email");
    $("#auth-pw-wrap").hidden = !m.fields.includes("pw");
    $("#auth-agree-wrap").hidden = !m.fields.includes("agree");
    $("#auth-pw").autocomplete = m.pw || "off";
    $("#auth-pw-label").textContent = mode === "login" ? "비밀번호" : "비밀번호 (8자 이상)";
    $("#auth-pw").value = "";
    $("#auth-submit").hidden = !m.submit;
    $("#auth-submit").textContent = m.submit || "";
    $("#auth-to-signup").hidden = mode !== "login";
    $("#auth-to-reset").hidden = mode !== "login";
    $("#auth-to-login").hidden = ["login", "wait", "newpw", "retry"].includes(mode);
    if (mode === "signup" && pendingInvite() && !msg) $("#auth-msg").textContent = `초대 코드 ${pendingInvite()} 로 합류합니다. 가입하면 다음 화면에 코드가 채워져 있습니다.`;
    showView("auth");
    if (m.fields.length) (m.fields.includes("name") ? $("#auth-name") : m.fields.includes("email") ? $("#auth-email") : $("#auth-pw")).focus();
  }

  async function submitAuth() {
    const email = $("#auth-email").value.trim();
    const pw = $("#auth-pw").value;
    const fail = (msg) => { $("#auth-msg").textContent = msg; };
    const btn = $("#auth-submit");
    if (AUTH[authMode].fields.includes("email") && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail("이메일 주소를 확인해 주세요.");
    if (AUTH[authMode].fields.includes("pw") && (authMode === "login" ? !pw : pw.length < 8)) return fail(authMode === "login" ? "비밀번호를 넣어 주세요." : "비밀번호는 8자 이상으로 정해 주세요.");
    if (authMode === "signup" && !$("#auth-agree").checked) return fail("이용약관과 개인정보처리방침에 동의해야 가입할 수 있습니다.");
    btn.disabled = true;
    try {
      if (authMode === "retry") await enter();
      else if (authMode === "login") { await api.auth.signIn(email, pw); await enter(); }
      else if (authMode === "signup") {
        const r = await api.auth.signUp(email, pw, $("#auth-name").value.trim().slice(0, 40), here());
        if (r.needsConfirm) setAuthMode("sent", `${email} 로 확인 메일을 보냈습니다. 메일의 링크를 누르면 가입이 끝납니다. (이미 가입한 주소라면 메일이 오지 않습니다 — 로그인해 주세요.)`);
        else await enter();
      } else if (authMode === "reset") {
        await api.auth.requestReset(email, here());
        setAuthMode("sent", `${email} 로 비밀번호 재설정 메일을 보냈습니다. 메일의 링크를 누르면 새 비밀번호를 정할 수 있습니다.`);
      } else if (authMode === "newpw") {
        await api.auth.updatePassword(pw);
        recovering = false;
        await enter("비밀번호를 바꿨습니다.");
      }
    } catch (e) { fail(Cloud.describeError(e)); }
    finally { btn.disabled = false; }
  }

  // ------------------------------------------------------------ 유통사 연결 화면
  function showOrg(msg = "") {
    server.inApp = false;
    $("#org-email").textContent = server.user?.email || "";
    if (!$("#org-myname").value) $("#org-myname").value = server.user?.user_metadata?.name || "";
    if (pendingInvite() && !$("#org-code").value) $("#org-code").value = pendingInvite();
    showView("org");
    showError(msg);
    (pendingInvite() ? $("#org-code") : $("#org-name")).focus();
  }
  async function orgAction(btn, fn) {
    btn.disabled = true;
    showError("");
    try { server.me = await fn(); clearInvite(); await openOrg(); }
    catch (e) { showError(Cloud.describeError(e)); }
    finally { btn.disabled = false; }
  }

  // ------------------------------------------------------------ 들어가기 / 나가기
  /** 로그인된 상태에서: 소속을 확인하고 유통사 화면 또는 작업 화면으로. */
  async function enter(note = "") {
    setAuthMode("wait", "불러오는 중…");
    let session = null;
    try {
      session = await api.auth.session();
      if (!session) return setAuthMode("login", note);
      server.user = session.user;
      server.me = await api.myContext();
    } catch (e) {
      if (e.code === "unauthorized" || e.code === "not_authenticated") { await api.auth.signOut(); return setAuthMode("login", Cloud.describeError(e)); }
      // 인터넷이 끊긴 채로 열었다: 이 브라우저에서 마지막으로 쓰던 유통사의 임시 저장으로 연다(연결되면 서버로 올라간다)
      const last = e.network ? lastContext() : null;
      if (!last || (session && session.user.id !== last.user_id)) return setAuthMode("retry", Cloud.describeError(e));
      server.me = last;
      server.user = session ? session.user : { id: last.user_id, email: last.email };
    }
    if (!server.me.org) return showOrg(note);
    await openOrg();
    if (note && server.inApp) $("#progress").textContent = note;
  }

  /** 유통사에 소속된 상태로 작업 화면을 연다: 서버(또는 임시 저장)의 작업공간을 불러오고 동기화를 시작한다. */
  async function openOrg() {
    const me = server.me;
    if (server.sync) server.sync.stop();
    const sync = Cloud.createSync({
      api, Store: app.Store, orgId: me.org.id, userId: me.user_id, clientId, storage: safeStorage,
      onStatus: renderStatus,
      onRemote: (ws, info) => { renderConflict(); renderLock(); return app.applyRemote(ws, info); },
      onEditor: () => renderLock(),
      onGone: (e) => gone(e),
    });
    let r;
    try { r = await sync.start(); }
    catch (e) { sync.stop(); return setAuthMode("retry", e.network ? "서버에 연결하지 못했습니다. 이 브라우저에 임시 저장된 데이터도 없어 열 수 없습니다. 인터넷 연결을 확인해 주세요." : Cloud.describeError(e)); }
    server.sync = sync;
    server.inApp = true;
    rememberContext(me);
    $("#legal-links").hidden = false;
    renderStatus(sync.status());
    renderConflict();
    renderLock();                                  // 다른 창이 편집 중이면 읽기 전용으로 연다
    if (!r.ws.settings.onboarded) showOnboard();
    else await app.openWorkspace(r.ws);
    server.inbound?.start().catch(() => { /* 받은 주문 확인 실패가 화면을 막지 않게 */ });
    server.ecount?.start().catch(() => { /* 이카운트 연결 상태 확인 실패가 화면을 막지 않게 */ });
    server.notify?.start().catch(() => { /* 알림톡 연결 상태 확인 실패가 화면을 막지 않게 */ });
  }

  // ------------------------------------------------------------ 시작 화면(서버 작업공간이 비어 있을 때) · 기존 데이터 올리기
  const ASKED_KEY = `${app.Store.KEY}.uploadAsked`;
  /** 이 브라우저에 서버 없이 쓰던 작업공간이 있으면 돌려준다(샘플·데모 데이터는 제외). */
  function legacyWorkspace() {
    try {
      if (localStorage.getItem(`${app.Store.KEY}.demo`)) return null;          // ?demo= 로 채운 시연용 데이터
      const ws = app.Store.load();
      return ws && ws.settings.onboarded && !ws.settings.sample && (ws.items.length || Object.keys(ws.clients).length) ? ws : null;
    } catch { return null; }
  }
  function showOnboard() {
    state.ws = null;
    app.renderChrome();
    showView("onboard");
    $("#ob-name-wrap").hidden = true;              // 유통사 이름은 이미 정했다
    $("#ob-hint").textContent = "거래처 정보는 유통사의 것입니다. 다른 유통사나 매칭 서비스에 쓰지 않습니다. 여기서 만든 데이터는 서버에 유통사 단위로 저장되고, 같은 유통사 사람끼리 함께 씁니다.";
    // 서버 작업공간이 비어 있고 이 브라우저에 예전 데이터가 있으면 한 번 묻는다
    const old = legacyWorkspace();
    let asked = "";
    try { asked = localStorage.getItem(ASKED_KEY) || ""; } catch { /* ignore */ }
    const offer = !!old && asked !== server.me.org.id;
    $("#ob-upload-box").hidden = !offer;
    if (offer) $("#ob-upload-info").textContent = `${old.settings.유통사명 ? `${old.settings.유통사명} · ` : ""}품목 ${old.items.length}개 · 거래처 ${Object.keys(old.clients).length}곳 · 확정한 날 ${old.days.length}일`;
  }
  const markAsked = () => { try { localStorage.setItem(ASKED_KEY, server.me.org.id); } catch { /* ignore */ } };
  async function uploadLegacy() {
    const ws = legacyWorkspace();
    if (!ws) { $("#ob-upload-box").hidden = true; return; }
    ws.settings.apiKey = ""; ws.settings.rememberKey = false;      // 키는 서버로 올리지 않는다(서버 모드에서는 쓰지도 않는다)
    markAsked();
    $("#ob-upload-box").hidden = true;
    app.startWorkspace(ws);                        // 화면에 올리고 저장 → 서버로 올라간다. 이 브라우저의 원래 데이터는 그대로 둔다
    await app.flushSave();
    const ok = server.sync && !server.sync.hasPending();
    $("#progress").textContent = ok
      ? `이 브라우저의 데이터를 서버로 올렸습니다 (품목 ${ws.items.length}개 · 거래처 ${Object.keys(ws.clients).length}곳 · 확정한 날 ${ws.days.length}일). 이제 같은 유통사 사람들이 함께 씁니다.`
      : "이 브라우저의 데이터를 불러왔습니다. 서버에 연결되면 올라갑니다(화면 위의 저장 상태를 확인하세요).";
  }

  /** 작업 화면을 닫는다(로그아웃·탈퇴·내보내짐). */
  function leaveApp() {
    server.inApp = false;
    server.me = null;
    if (server.sync) { server.sync.stop(); server.sync = null; }
    server.inbound?.stop();
    server.ecount?.stop();
    server.notify?.stop();
    $("#sync-status").hidden = true;
    $("#conflict-banner").hidden = true;
    $("#lock-banner").hidden = true;
    app.setReadOnly(false);
    app.closeWorkspace();
  }

  /** 서버가 "더는 이 유통사 사람이 아니다 / 로그인이 끝났다"고 알려 왔을 때. */
  async function gone(e) {
    if (!server.inApp) return;
    if (e.code === "no_org") {
      server.sync?.forget();                       // 더는 이 유통사 사람이 아니다: 이 브라우저의 임시 저장도 지운다
      leaveApp(); forgetContext();
      try { server.me = await api.myContext(); } catch { server.me = { org: null }; }
      return showOrg("유통사에서 내보내졌거나 유통사가 삭제되어 더 이상 볼 수 없습니다.");
    }
    leaveApp();
    await api.auth.signOut();
    setAuthMode("login", Cloud.describeError(e));
  }

  let logoutArmed = false;
  async function logout(msg = "") {
    const sync = server.sync;
    if (sync) {
      await app.flushSave();
      if (sync.hasPending() && !logoutArmed) {
        // 아직 서버에 못 올린 변경이 있다(오프라인 등). 한 번 더 누르면 이 브라우저에 남겨 둔 채 로그아웃한다.
        logoutArmed = true; setTimeout(() => { logoutArmed = false; }, 8000);
        return showError("아직 서버에 올리지 못한 변경이 있습니다. 연결된 뒤 다시 로그아웃하세요. 지금 나가려면 한 번 더 누르세요(올리지 못한 변경은 이 브라우저에 남아 다음 로그인 때 올라갑니다).");
      }
      if (!sync.hasPending()) { await sync.release(); sync.forget(); forgetContext(); }   // 공용 PC 에 유통사 데이터를 남기지 않는다
    }
    logoutArmed = false;
    await api.auth.signOut();
    leaveApp();
    server.user = null;
    setAuthMode("login", msg);
  }

  // ------------------------------------------------------------ 저장 상태 한 줄 · 충돌 알림
  const hhmm = (t) => new Date(t).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
  function renderStatus(s) {
    const el = $("#sync-status");
    if (!server.inApp && !server.sync) { el.hidden = true; return; }
    const text = {
      saved: `저장됨${s.savedAt ? ` ${hhmm(s.savedAt)}` : ""}`,
      saving: "저장 중…",
      offline: `오프라인 — ${s.pending ? "연결되면 올립니다" : "연결을 기다리는 중"}`,
      conflict: "충돌 — 최신본을 다시 불러왔습니다",
      error: `저장 실패 — ${Cloud.describeError(s.error)}`,
    }[s.state] || "";
    el.hidden = false;
    el.dataset.state = s.state;
    el.textContent = text + (s.cacheOk ? "" : " · 이 브라우저에 임시 저장 불가");
    el.title = s.state === "offline" ? "인터넷이 끊겼습니다. 작업은 이 브라우저에 임시 저장되고, 다시 연결되면 서버로 올라갑니다." : "";
    const st = $("#storage-status");
    if (st) st.textContent = `서버 저장 상태: ${text}.`;
  }
  /** 누가 편집 중인지: 다른 창이 오늘 작업을 편집 중이면 이름을 띄우고 주문 처리 화면을 읽기 전용으로 한다. */
  function renderLock() {
    const sync = server.sync;
    const readOnly = !!sync && !sync.isEditor;
    app.setReadOnly(readOnly);
    $("#lock-banner").hidden = !readOnly;
    if (!readOnly) return;
    const ed = sync.editor;
    const who = !ed ? "다른 창에서" : ed.user_id === server.me?.user_id ? "내가 다른 창(또는 다른 PC)에서" : `${ed.name || "다른 담당자"}님이`;
    $("#lock-text").textContent = `${who} 오늘 작업을 편집 중입니다. 이 화면의 주문 처리는 읽기 전용이고 바뀌는 내용이 자동으로 보입니다. (품목 사전·거래처·설정은 고칠 수 있습니다.)`;
  }
  function renderConflict() {
    const c = server.sync?.getConflict();
    $("#conflict-banner").hidden = !c;
    if (!c) return;
    const what = c.rejected.map((p) => (p === "workspace" ? "품목 사전·거래처·설정" : "오늘 작업")).join(", ");
    const by = server.sync.status().conflict?.by;
    $("#conflict-text").textContent = `${by ? `${by}님이` : "다른 곳에서"} 먼저 저장해서 최신본을 다시 불러왔습니다. 저장되지 않은 내 변경분(${what})은 지워지지 않고 이 브라우저에 보관되어 있습니다.`;
  }

  // ------------------------------------------------------------ 설정 → 계정 · 직원
  const acctError = (e) => { const el = $("#acct-error"); el.textContent = e ? (typeof e === "string" ? e : Cloud.describeError(e)) : ""; el.hidden = !e; };
  const fmtDay = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "" : `${d.getMonth() + 1}/${d.getDate()}`; };
  const inviteLink = (code) => `${here()}?invite=${encodeURIComponent(code)}`;

  async function renderAccount() {
    const me = server.me;
    $("#account-card").hidden = !me?.org;
    if (!me?.org) return;
    const owner = me.role === "owner";
    $("#acct-info").textContent = `${me.email || server.user?.email || ""} · ${owner ? "대표" : "담당자"} · ${me.org.name}`;
    if (document.activeElement !== $("#acct-name")) $("#acct-name").value = me.display_name || "";
    $("#invite-box").hidden = !owner;
    $("#delete-box").hidden = !owner;
    $("#leave-box").hidden = owner;
    acctError("");
    try {
      const [members, invites] = await Promise.all([api.listMembers(), owner ? api.listInvites() : []]);
      $("#team-list").innerHTML = `<div class="table-wrap"><table><thead><tr><th>이름</th><th>역할</th><th>이메일</th><th>합류</th><th></th></tr></thead><tbody>` +
        members.map((m) => `<tr>
          <td>${esc(m.display_name || "(이름 없음)")}${m.user_id === me.user_id ? ' <span class="badge">나</span>' : ""}</td>
          <td>${m.role === "owner" ? "대표" : "담당자"}</td><td>${esc(m.email)}</td><td>${esc(fmtDay(m.joined_at))}</td>
          <td>${owner && m.role !== "owner" ? `<button type="button" class="ghost small danger" data-remove="${esc(m.user_id)}">내보내기</button>` : ""}</td>
        </tr>`).join("") + `</tbody></table></div>`;
      $("#team-list").querySelectorAll("[data-remove]").forEach((b) => armed(b, "정말 내보내기", async () => {
        try { await api.removeMember(b.dataset.remove); await renderAccount(); } catch (e) { acctError(e); }
      }));
      $("#invite-list").innerHTML = invites.length ? `<div class="table-wrap"><table><thead><tr><th>초대 코드</th><th>만료</th><th></th></tr></thead><tbody>` +
        invites.map((i) => `<tr><td><span class="invite-code">${esc(i.code)}</span></td><td>${esc(fmtDay(i.expires_at))}까지</td>
          <td><button type="button" class="ghost small" data-copy-invite="${esc(i.code)}">링크 복사</button>
              <button type="button" class="ghost small danger" data-revoke="${esc(i.code)}">지우기</button></td></tr>`).join("") + `</tbody></table></div>`
        : `<p class="hint">쓰지 않은 초대 코드가 없습니다.</p>`;
      $("#invite-list").querySelectorAll("[data-copy-invite]").forEach((b) => b.addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(inviteLink(b.dataset.copyInvite)); b.textContent = "복사했어요"; }
        catch { b.textContent = inviteLink(b.dataset.copyInvite); }
        setTimeout(() => { b.textContent = "링크 복사"; }, 2500);
      }));
      $("#invite-list").querySelectorAll("[data-revoke]").forEach((b) => b.addEventListener("click", async () => {
        try { await api.revokeInvite(b.dataset.revoke); await renderAccount(); } catch (e) { acctError(e); }
      }));
    } catch (e) { acctError(e); }
  }

  function bind() {
    $("#auth-form").addEventListener("submit", (e) => { e.preventDefault(); submitAuth(); });
    $("#auth-to-signup").addEventListener("click", () => setAuthMode("signup"));
    $("#auth-to-reset").addEventListener("click", () => setAuthMode("reset"));
    $("#auth-to-login").addEventListener("click", () => setAuthMode("login"));
    $("#org-logout").addEventListener("click", () => logout());
    $("#org-create-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const name = $("#org-name").value.trim();
      if (!name) return showError("유통사 이름을 적어 주세요.");
      orgAction($("#org-create"), () => api.createOrg(name, $("#org-myname").value.trim()));
    });
    $("#org-join-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const code = $("#org-code").value.trim();
      if (!code) return showError("초대 코드를 넣어 주세요.");
      orgAction($("#org-join"), () => api.joinOrg(code, $("#org-myname").value.trim()));
    });
    $("#acct-logout").addEventListener("click", () => logout());
    $("#acct-name").addEventListener("change", async (e) => {
      try { server.me = await api.setDisplayName(e.target.value.trim()); await renderAccount(); } catch (err) { acctError(err); }
    });
    // 대표가 설정에서 유통사 이름을 바꾸면 서버의 유통사 이름(직원 화면·삭제 확인에 쓰임)도 같이 바꾼다
    $("#s-name").addEventListener("change", async (e) => {
      const name = e.target.value.trim().slice(0, 40);
      if (!server.inApp || server.me?.role !== "owner" || !name || name === server.me.org.name) return;
      try { server.me = await api.renameOrg(name); rememberContext(server.me); await renderAccount(); } catch (err) { acctError(err); }
    });
    $("#invite-create").addEventListener("click", async () => {
      try { await api.createInvite(); await renderAccount(); } catch (e) { acctError(e); }
    });
    const leave = async () => { await app.flushSave(); await server.sync?.release(); server.sync?.stop(); await api.leaveOrg(); server.sync?.forget(); forgetContext(); };
    armed($("#org-leave"), "정말 나가기 — 한 번 더", async () => {
      try { await leave(); leaveApp(); server.me = await api.myContext(); showOrg("유통사에서 나왔습니다."); } catch (e) { acctError(e); }
    });
    armed($("#acct-delete"), "정말 삭제 — 한 번 더", async () => {
      try { await leave(); await api.deleteAccount(); await logout("계정을 삭제했습니다."); } catch (e) { acctError(e); }
    });
    $("#conflict-download").addEventListener("click", () => {
      const c = server.sync?.getConflict();
      if (c) app.saveFile(new Blob([app.Store.exportJson(c.ws)], { type: "application/json" }), `오더노트_내변경분_${app.Store.today()}.json`);
    });
    armed($("#conflict-dismiss"), "닫으면 보관분을 지웁니다 — 한 번 더", async () => { server.sync?.clearConflict(); renderConflict(); });
    $("#ob-upload").addEventListener("click", async (e) => { e.target.disabled = true; try { await uploadLegacy(); } finally { e.target.disabled = false; } });
    $("#ob-upload-skip").addEventListener("click", () => { markAsked(); $("#ob-upload-box").hidden = true; });
    $("#lock-take").addEventListener("click", async (e) => {
      e.target.disabled = true;
      try { await server.sync?.takeOver(); renderLock(); if (server.sync && !server.sync.isEditor) showError("넘겨받지 못했습니다. 연결을 확인하고 다시 눌러 주세요."); }
      finally { e.target.disabled = false; }
    });
    // 다시 연결됐거나 화면으로 돌아왔을 때 바로 서버와 맞춘다
    window.addEventListener("online", () => server.sync?.poll());
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") server.sync?.poll(); });
    armed($("#org-delete"), "되돌릴 수 없습니다 — 한 번 더", async () => {
      const typed = $("#org-delete-confirm").value.trim();
      if (typed !== server.me.org.name) return acctError(`확인을 위해 유통사 이름(${server.me.org.name})을 그대로 적어 주세요.`);
      try {
        server.sync?.stop();
        await api.deleteOrg(typed);
        server.sync?.forget(); forgetContext();
        await api.deleteAccount();
        $("#org-delete-confirm").value = "";
        await logout("유통사 데이터와 계정을 모두 삭제했습니다. 이용해 주셔서 감사합니다.");
      } catch (e) { acctError(e); }
    });
    api.auth.onChange((event) => {
      if (event === "PASSWORD_RECOVERY") { recovering = true; setAuthMode("newpw", "새 비밀번호를 정해 주세요."); }
      else if (event === "SIGNED_OUT" && server.inApp) { leaveApp(); server.user = null; setAuthMode("login", "로그아웃됐습니다."); }
    });
  }

  Object.assign(server, {
    renderAccount, logout, enter,
    /** 화면의 현재 작업공간을 저장한다(임시 저장 + 서버). app.js 의 doSave 가 부른다. */
    save() { if (server.sync && state.ws) server.sync.save(state.ws); },
    async flush() { if (server.sync && state.ws) { server.sync.save(state.ws); await server.sync.flush(); } },
  });
  bind();

  // ------------------------------------------------------------ 시작
  setAuthMode("wait", "연결 중…");
  let session = null, offline = false;
  try { session = await api.auth.session(); }
  catch (e) { offline = !!e.network; }
  if (recovering && session) { server.user = session.user; setAuthMode("newpw", "새 비밀번호를 정해 주세요."); }
  else if (session || offline) await enter();          // 끊긴 채로 열었으면 enter 가 임시 저장으로 연다
  else setAuthMode(pendingInvite() ? "signup" : "login");
  return server;
}
