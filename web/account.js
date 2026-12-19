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
  const server = { api, me: null, user: null, inApp: false };
  let recovering = wantsRecovery;

  // ------------------------------------------------------------ 로그인 화면
  let authMode = "login";
  const AUTH = {
    login: { title: "로그인", submit: "로그인", fields: ["email", "pw"], pw: "current-password" },
    signup: { title: "가입하기", submit: "가입하기", fields: ["name", "email", "pw", "agree"], pw: "new-password" },
    reset: { title: "비밀번호 재설정", submit: "재설정 메일 보내기", fields: ["email"] },
    newpw: { title: "새 비밀번호 정하기", submit: "비밀번호 바꾸기", fields: ["pw"], pw: "new-password" },
    sent: { title: "메일을 확인해 주세요", fields: [] },
    wait: { title: "오더노트", fields: [] },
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
    $("#auth-to-login").hidden = ["login", "wait", "newpw"].includes(mode);
    if (mode === "signup" && pendingInvite() && !msg) $("#auth-msg").textContent = `초대 코드 ${pendingInvite()} 로 합류합니다. 가입하면 다음 화면에 코드가 채워져 있습니다.`;
    showView("auth");
    if (mode !== "wait" && mode !== "sent") (m.fields.includes("name") ? $("#auth-name") : m.fields.includes("email") ? $("#auth-email") : $("#auth-pw")).focus();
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
      if (authMode === "login") { await api.auth.signIn(email, pw); await enter(); }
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
    const session = await api.auth.session();
    if (!session) return setAuthMode("login", note);
    server.user = session.user;
    try { server.me = await api.myContext(); }
    catch (e) {
      if (e.code === "unauthorized" || e.code === "not_authenticated") { await api.auth.signOut(); return setAuthMode("login", Cloud.describeError(e)); }
      return setAuthMode("login", Cloud.describeError(e));
    }
    if (!server.me.org) return showOrg(note);
    await openOrg();
    if (note) $("#progress").textContent = note;
  }

  /** 유통사에 소속된 상태로 작업 화면을 연다. */
  async function openOrg() {
    server.inApp = true;
    $("#legal-links").hidden = false;
    await app.openLocal();
  }

  /** 작업 화면을 닫는다(로그아웃·탈퇴·내보내짐). */
  function leaveApp() {
    server.inApp = false;
    server.me = null;
    app.closeWorkspace();
  }

  async function logout(msg = "") {
    await app.flushSave();
    await api.auth.signOut();
    leaveApp();
    server.user = null;
    setAuthMode("login", msg);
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
    $("#invite-create").addEventListener("click", async () => {
      try { await api.createInvite(); await renderAccount(); } catch (e) { acctError(e); }
    });
    armed($("#org-leave"), "정말 나가기 — 한 번 더", async () => {
      try { await app.flushSave(); await api.leaveOrg(); leaveApp(); server.me = await api.myContext(); showOrg("유통사에서 나왔습니다."); } catch (e) { acctError(e); }
    });
    armed($("#acct-delete"), "정말 삭제 — 한 번 더", async () => {
      try { await app.flushSave(); await api.leaveOrg(); await api.deleteAccount(); await logout("계정을 삭제했습니다."); } catch (e) { acctError(e); }
    });
    armed($("#org-delete"), "되돌릴 수 없습니다 — 한 번 더", async () => {
      const typed = $("#org-delete-confirm").value.trim();
      if (typed !== server.me.org.name) return acctError(`확인을 위해 유통사 이름(${server.me.org.name})을 그대로 적어 주세요.`);
      try {
        await api.deleteOrg(typed);
        app.forgetServerData();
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

  Object.assign(server, { renderAccount, logout, enter });
  bind();

  // ------------------------------------------------------------ 시작
  setAuthMode("wait", "연결 중…");
  let session = null;
  try { session = await api.auth.session(); }
  catch (e) { setAuthMode("login", Cloud.describeError(e)); return server; }
  if (recovering && session) { server.user = session.user; setAuthMode("newpw", "새 비밀번호를 정해 주세요."); }
  else if (session) await enter();
  else setAuthMode(pendingInvite() ? "signup" : "login");
  return server;
}
