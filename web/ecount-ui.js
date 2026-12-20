// 이카운트에 직접 입력 화면(서버 모드에서만 불러온다 — web/account.js 가 불러온다).
//
//  * 주문 처리 탭: 납품분을 확정한 뒤에만 "이카운트로 보내기"가 보인다. 누르면 미리보기 → 확인 → 보내기 → 거래처별 결과.
//      미리보기와 보내기는 서버 함수(ecount)가 같은 계획으로 한다 — 화면은 "어느 거래처에 어떤 품목을 몇 개"만 보내고,
//      이카운트 코드는 서버가 그 유통사의 사전에서 찾는다. 줄은 엑셀과 같은 규칙(web/ecount.js)으로 묶는다.
//  * 설정 탭: 연결(회사코드·사용자 ID·API 인증키·테스트/실서버) 저장·시험·지우기는 대표만. 인증키는 입력만 하고 다시 받아 오지 않는다.
//  * 기록 탭: 전송 이력(언제·누가·몇 건·전표번호)과 "보냈는지 알 수 없음"의 확인 처리.
//  * 테스트 서버에 연결된 동안에는 화면 위에 "이카운트: 테스트 서버"가 계속 보인다.
//
// 브라우저는 이카운트를 직접 부르지 않는다. 화면에 넣는 글(거래처 이름·이카운트가 준 실패 사유)은 전부 esc() 를 거친다.
// 보내는 것은 사람이 누를 때뿐이다 — 확정했다고 자동으로 보내지 않고, 응답을 못 받은 전송을 자동으로 다시 보내지도 않는다.
const Cloud = window.OrderNoteCloud;
const SETUP_DOC = "https://github.com/jinsung-kim-ykb/ordernote/blob/main/docs/ECOUNT_SETUP.md";
const MAX_SEND_LINES = 300;                    // 서버 함수의 MAX_SEND_LINES 와 같다(이카운트 저장 호출 한 번에 나가는 줄 수)
const MAX_WAIT_S = 20;                         // 호출 간격 때문에 기다리라고 하면 이만큼까지는 화면이 대신 기다렸다가 이어서 보낸다

// 사람이 읽는 문구
const ERRORS = {
  not_configured: "서버에 이카운트 설정(암호화 비밀값)이 아직 되어 있지 않습니다. 저장소 주인이 서버 비밀값을 넣어야 합니다.",
  invalid_input: "서버가 받아들이지 않는 값이 있습니다. 회사코드·사용자 ID·인증키를 확인해 주세요.",
  owner_only: "대표만 할 수 있는 일입니다.",
  not_found: "서버에 이카운트 기능이 아직 배포되지 않았습니다.",
};
const REASONS = {
  halted: "이카운트 오류가 이어져 멈춰 있습니다. 원인을 확인한 뒤 \"다시 켜기\"를 눌러 주세요.",
  too_many_errors: "최근 한 시간 동안 이카운트 오류가 너무 많아 더 부르지 않습니다(이카운트가 계정을 막지 않게). 한 시간쯤 뒤에 다시 해 주세요. 그동안은 엑셀로 올릴 수 있습니다.",
  not_configured: ERRORS.not_configured,
  key_unreadable: "저장된 인증키를 읽을 수 없습니다(서버 비밀값이 바뀌었을 수 있습니다). 대표가 인증키를 다시 넣어 주세요.",
  zone_failed: "이카운트가 회사코드를 받아들이지 않았습니다.",
  login_failed: "이카운트 로그인에 실패했습니다. 회사코드·사용자 ID·API 인증키와 보낼 곳(테스트/실서버)을 확인해 주세요.",
  rate_limited: "이카운트가 호출 제한으로 거절했습니다. 잠시 뒤 다시 해 주세요.",
  no_response: "이카운트의 응답을 받지 못했습니다.",
  busy: "지금 다른 사람이(또는 다른 창이) 이카운트로 보내는 중입니다. 잠시 뒤 다시 눌러 주세요.",
  stale: "그 사이 전송 기록이 바뀌었습니다. 다시 눌러 주세요.",
  not_connected: "이카운트 연결이 없습니다.",
};
const REJECTED = {
  warehouse: "출하창고 코드가 없습니다 — 설정 → 이카운트 업로드에서 넣어 주세요",
  unknown_client: "거래처가 서버의 거래처 목록에 없습니다(저장이 아직 안 됐을 수 있습니다)",
  client_code: "이카운트 거래처코드가 없습니다",
  unknown_item: "품목 사전에 없는 품목이 있습니다",
  item_code: "이카운트 품목코드가 없는 품목이 있습니다",
  date_range: "납품일이 오늘에서 너무 멉니다(60일)",
  too_many_lines: "한 거래처의 줄이 300개를 넘습니다 — 엑셀로 올려 주세요",
};
const SLIP_ERRORS = {
  rejected: "이카운트가 거절함", rate_limited: "이카운트 호출 제한", session_expired: "로그인 만료 — 다시 보내 주세요",
  no_response: "응답 없음", unreadable: "응답을 읽지 못함", interrupted: "보내는 중에 끊김", partial: "일부 줄만 들어갔을 수 있음", partial_unclear: "어느 전표가 들어갔는지 알 수 없음", no_slip_no: "전표번호를 받지 못함",
};

export function createEcountUi(app, server) {
  const { $, esc, state, ON, showError } = app;
  const api = server.api;
  const Ecount = () => window.OrderNoteEcount;
  const dlg = () => $("#ecount-dialog");

  let available = true;            // false = 서버에 4단계 DB 가 아직 없다 → 이 기능을 숨긴다
  let settings = null;             // ecount_settings(): { connected, env, item_code_mode, halted, … , is_owner }
  let started = false, busy = false;
  let view = null;                 // 열려 있는 미리보기: { built, preview, resend:Set, results }
  let prodArmed = null;

  const missing = (e) => !!e && (e.status === 404 || e.code === "PGRST202" || e.code === "42883" || e.pg === "42883" || e.code === "not_found");
  const inWorkspace = () => !!server.inApp && !!server.sync && !!state.ws && !!state.ws.settings.onboarded;
  const describe = (e) => (e && Object.prototype.hasOwnProperty.call(ERRORS, e.code) ? ERRORS[e.code] : Cloud.describeError(e));
  const when = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "" : `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
  const day = (iso) => { const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(String(iso)); return m ? `${+m[1]}/${+m[2]}` : String(iso || ""); };
  const envName = (env) => (env === "prod" ? "실서버" : "테스트 서버");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const reasonText = (r) => {
    if (r.reason === "wait") return `이카운트는 ${r.what === "save" ? "저장을 10초에 한 번" : "로그인을 10분에 한 번"}만 받는 것으로 알려져 있습니다. ${waitText(r.wait_s)} 뒤에 다시 해 주세요.`;
    const base = Object.prototype.hasOwnProperty.call(REASONS, r.reason) ? REASONS[r.reason] : "이카운트로 보내지 못했습니다.";
    return r.message ? `${base} (이카운트: ${r.message})` : base;
  };
  const waitText = (s) => (s >= 90 ? `${Math.ceil(s / 60)}분` : `${Math.max(1, Math.ceil(s || 1))}초`);

  // ------------------------------------------------------------ 화면 위 표시 · 보내기 버튼
  function render() {
    const on = inWorkspace() && available && !!settings && settings.connected;
    // 테스트 서버에 연결된 동안은 어느 화면에서든 계속 보여 준다
    $("#ecount-env").hidden = !(on && settings.env === "test");
    const btn = $("#ecount-send");
    // 확정한 뒤에만 보인다(확정 전에는 버튼 자체가 없다)
    btn.hidden = !(on && !!state.result && !!state.ws.session.confirmedAt);
    btn.disabled = busy || !!state.readOnly;
    btn.title = state.readOnly ? "오늘 작업을 편집 중인 사람만 이카운트로 보낼 수 있습니다" : "";
    btn.textContent = on && settings.env === "test" ? "이카운트로 보내기 (테스트 서버)" : "이카운트로 보내기";
    renderFootNote();
  }
  /** 화면 아래 한 줄의 "ERP 직접 연동 없음"을 연결 상태에 맞게 바꾼다(카카오 수신 쪽 문구는 web/inbound-ui.js 가 쓴다). */
  function renderFootNote() {
    const el = $("#foot-note");
    if (!el || !inWorkspace() || !settings || !settings.connected) return;
    const now = `이카운트 직접 입력 연결됨(${envName(settings.env)})`;
    el.textContent = el.textContent.replace("카카오·ERP 직접 연동 없음(카톡 내보내기 붙여넣기 → 엑셀 업로드)", `카카오 직접 연동 없음(카톡 내보내기 붙여넣기) · ${now}`)
      .replace("ERP 직접 연동 없음(엑셀 업로드)", now).replace(/이카운트 직접 입력 연결됨\([^)]*\)/, now);
  }

  async function refresh() {
    if (!inWorkspace() || !available) return render();
    try { settings = await api.ecountSettings(); }
    catch (e) { if (missing(e)) { available = false; settings = null; } /* 연결 오류는 다음에 다시 */ }
    render();
  }

  // ------------------------------------------------------------ 미리보기
  const fail = (msg) => { const el = $("#ec-error"); el.textContent = msg || ""; el.hidden = !msg; };
  const progress = (msg) => { $("#ec-progress").textContent = msg || ""; };
  const key = (s) => `${s.date}|${s.client}`;

  /** 이카운트 코드가 없어 빠지는 줄(화면이 계산한 것): 거래처코드가 없는 거래처, 이카운트 품목코드가 없는 품목. */
  function excludedHtml(excluded) {
    if (!excluded.length) return "";
    const byClient = new Map(), items = [], late = [];
    for (const x of excluded) {
      if (x.why === "unconfirmed") late.push(x);
      else if (x.why === "client_code") byClient.set(x.client, (byClient.get(x.client) || 0) + 1);
      else items.push(x);
    }
    const parts = [];
    if (late.length) parts.push(`<li><strong>확정한 뒤에 들어온 줄 ${esc(late.length)}개</strong> — ${late.slice(0, 12).map((x) => `${esc(x.client)}: ${esc(x.name)} ${esc(ON.fmtNum(x.qty))}`).join(", ")}${late.length > 12 ? ` 외 ${esc(late.length - 12)}줄` : ""}. 납품분을 다시 확정하면 보낼 수 있습니다(확정한 것만 보냅니다).</li>`);
    if (byClient.size) parts.push(`<li><strong>이카운트 거래처코드가 없는 거래처 ${esc(byClient.size)}곳</strong> — ${[...byClient].map(([c, n]) => `${esc(c)} <span class="muted">(${esc(n)}줄)</span>`).join(", ")}. 거래처 화면에서 거래처코드를 넣으면 보낼 수 있습니다.</li>`);
    if (items.length) parts.push(`<li><strong>이카운트 품목코드가 없는 품목 ${esc(items.length)}줄</strong> — ${items.slice(0, 12).map((x) => `${esc(x.client)}: ${esc(x.name)} ${esc(ON.fmtNum(x.qty))}`).join(", ")}${items.length > 12 ? ` 외 ${esc(items.length - 12)}줄` : ""}. 품목 사전의 "이카운트 코드" 칸에 넣으면 보낼 수 있습니다.</li>`);
    return `<div class="ec-excluded" id="ec-excluded"><strong>보내지 않는 줄 ${esc(excluded.length)}개</strong> (이카운트 코드가 없는 줄은 추측으로 채우지 않습니다. 엑셀에는 들어갑니다)<ul>${parts.join("")}</ul></div>`;
  }

  function slipStatusHtml(s) {
    const prior = s.prior;
    const sentBy = prior ? ` <span class="muted small">(${esc(when(prior.at))} ${esc(prior.by || "")}${prior.slip_nos.length ? ` · 전표 ${esc(prior.slip_nos.join(", "))}` : ""})</span>` : "";
    const unknown = prior && prior.unknown ? ` <span class="badge warn">보냈는지 알 수 없는 전표 ${esc(prior.unknown)}건 — 이카운트에서 확인</span>` : "";
    const again = (label) => `<label class="ec-resend"><input type="checkbox" data-ec-resend="${esc(key(s))}" ${view.resend.has(key(s)) ? "checked" : ""}> ${esc(label)}</label>`;
    if (s.status === "new") return `<span class="badge add">보냄</span> ${esc(s.send_lines)}줄`;
    if (s.status === "added") return `<span class="badge add">늘어난 줄만 보냄</span> ${esc(s.send_lines)}줄 <span class="muted small">(전체 ${esc(s.lines)}줄 중 나머지는 이미 보냄)</span>${sentBy}${unknown}`;
    if (s.status === "forced") return `<span class="badge warn">다시 보냄 — 전표가 하나 더 생깁니다</span> ${esc(s.send_lines)}줄${sentBy}${unknown} ${again("다시 보내기")}`;
    if (s.status === "sent") return `<span class="badge ok">이미 보냄</span>${sentBy}${unknown} ${again("다시 보내기")}`;
    if (s.status === "changed") {
      const gone = (s.missing || []).map((m) => `${esc(itemName(m.code))} ${esc(m.qty)}${m.count > 1 ? ` ×${esc(m.count)}` : ""}`).join(", ");
      return `<span class="badge warn">보낸 뒤 내용이 바뀜 — 보내지 않습니다</span>${sentBy}${unknown}<div class="muted small">보낸 줄 중 지금은 없는 것: ${gone}. 이카운트에서 그 전표를 고치세요. 새 전표로 전부 다시 넣으려면 → ${again("전체 다시 보내기(전표가 하나 더 생깁니다)")}</div>`;
    }
    return `<span class="badge warn">보내지 않음</span> <span class="small">${esc(REJECTED[s.reason] || "받을 수 없는 전표")}${s.code ? ` (${esc(itemName(s.code))})` : ""}</span>`;
  }
  const itemName = (code) => { const i = state.ws.items.find((x) => x.품목코드 === code); return i ? i.품목명 : code; };

  function renderPreview() {
    const { built, preview } = view;
    const t = preview ? preview.totals : { send_slips: 0, send_lines: 0, sent: 0, changed: 0, rejected: 0 };
    const env = settings.env;
    $("#ec-env").textContent = envName(env);
    $("#ec-env").className = `badge ${env === "prod" ? "add" : "warn"}`;
    const head = `<p class="ec-summary" id="ec-summary"><strong>보낼 거래처 ${esc(t.send_slips)}곳 · 줄 ${esc(t.send_lines)}개</strong>`
      + (t.sent ? ` · 이미 보낸 거래처 ${esc(t.sent)}곳` : "") + (t.changed ? ` · 보낸 뒤 바뀐 거래처 ${esc(t.changed)}곳` : "")
      + (built.excluded.some((x) => x.why !== "unconfirmed") ? ` · 이카운트 코드가 없어 빠지는 줄 ${esc(built.excluded.filter((x) => x.why !== "unconfirmed").length)}개` : "")
      + (built.excluded.some((x) => x.why === "unconfirmed") ? ` · 확정한 뒤에 들어온 줄 ${esc(built.excluded.filter((x) => x.why === "unconfirmed").length)}개(다시 확정하면 보냄)` : "") + `</p>`
      + `<p class="hint" style="margin:0">${env === "prod" ? "<strong>실서버입니다 — 보내면 실제 장부에 전표가 생깁니다.</strong>" : "테스트 서버로 보냅니다."} 같은 거래처·같은 납품일이 한 전표입니다. 단가·금액은 넣지 않습니다.</p>`;
    const warn = built.noWarehouse ? `<p class="banner warn" id="ec-nowarehouse">출하창고 코드가 없어 보낼 수 없습니다. 설정 → 이카운트 업로드에서 출하창고 코드를 넣어 주세요.</p>` : "";
    const halt = settings.halted ? `<p class="banner warn" id="ec-halted">${esc(REASONS.halted)} <button type="button" class="small" data-ec-resume>확인했어요 — 다시 켜기</button></p>` : "";
    const rows = preview ? preview.slips.map((s) => `<tr data-ec-slip="${esc(key(s))}" data-status="${esc(s.status)}"><td>${esc(s.client)}</td><td>${esc(day(s.date))}</td><td>${slipStatusHtml(s)}</td></tr>`).join("") : "";
    const table = rows ? `<div class="table-wrap ec-table"><table><thead><tr><th>거래처</th><th>납품일</th><th>이번에</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : `<p class="empty">보낼 수 있는 줄이 없습니다.</p>`;
    $("#ec-body").innerHTML = head + halt + warn + table + excludedHtml(built.excluded);
    const go = $("#ec-go");
    go.hidden = false;
    go.disabled = busy || !t.send_slips || built.noWarehouse || !!settings.halted;
    go.textContent = t.send_slips ? `보내기 (${t.send_slips}곳 · ${t.send_lines}줄)` : "보낼 것이 없습니다";
    $("#ec-excel").hidden = true;
    $("#ec-body").querySelectorAll("[data-ec-resend]").forEach((cb) => cb.addEventListener("change", async () => {
      if (cb.checked) view.resend.add(cb.dataset.ecResend); else view.resend.delete(cb.dataset.ecResend);
      await loadPreview();
    }));
    bindBodyButtons();
  }

  /** 서버에 미리보기를 묻는다(이카운트를 부르지 않는다). 무엇이 나가고 무엇이 이미 나갔는지는 서버가 정한다. */
  async function loadPreview() {
    fail("");
    busy = true; progress("확인하는 중…");
    try {
      view.preview = view.built.slips.length ? await api.ecount({ action: "preview", slips: view.built.slips, resend: [...view.resend] }) : null;
      if (view.preview && view.preview.settings) settings = view.preview.settings;
    } catch (e) { view.preview = null; fail(`미리보기를 만들지 못했습니다: ${describe(e)}`); }
    busy = false; progress("");
    renderPreview();
    render();
  }

  async function open() {
    if (busy || state.readOnly || !state.result || !settings || !settings.connected) return;
    showError("");
    busy = true; render();
    try {
      // 서버가 검증에 쓰는 것은 DB 에 저장된 사전·오늘 작업이다: 방금 고친 것(확정·거래처코드)이 먼저 올라가 있어야 한다
      await app.flushSave();
      if (server.sync && server.sync.hasPending()) { showError("저장이 아직 서버에 올라가지 않았습니다(오프라인?). 저장된 뒤에 이카운트로 보낼 수 있습니다."); return; }
      settings = await api.ecountSettings();
      if (!settings.connected) return;
      // 확정한 줄만 보낸다: 확정한 뒤에 들어온 줄(화면의 "추가분")은 다시 확정할 때까지 뺀다
      const confirmed = new Set(state.ws.session.confirmedKeys || []);
      view = { built: Ecount().slips(ON, state.ws, state.result, { itemCodeMode: settings.item_code_mode, skip: (r) => !confirmed.has(r.key) }), preview: null, resend: new Set(), results: null };
      $("#ec-title").textContent = "이카운트로 보내기 — 미리보기";
      $("#ec-body").innerHTML = "";
      if (!dlg().open) dlg().showModal();
    } catch (e) { showError(`이카운트 미리보기를 열지 못했습니다: ${describe(e)}`); return; }
    finally { busy = false; render(); }
    await loadPreview();
  }

  // ------------------------------------------------------------ 보내기
  /** 보낼 전표를 저장 호출 한 번(300줄)에 들어가는 묶음으로 나눈다. 전표 하나를 둘로 쪼개지 않는다. */
  function chunks(slips) {
    const out = [];
    let cur = [], n = 0;
    for (const s of slips) {
      if (cur.length && n + s.lines.length > MAX_SEND_LINES) { out.push(cur); cur = []; n = 0; }
      cur.push(s); n += s.lines.length;
    }
    if (cur.length) out.push(cur);
    return out;
  }

  async function send() {
    if (busy || !view || !view.preview) return;
    const sendable = new Set(view.preview.slips.filter((s) => ["new", "added", "forced"].includes(s.status)).map(key));
    const slips = view.built.slips.filter((s) => sendable.has(key(s)));        // 그 거래처·납품일의 지금 내용 전체를 보낸다(이미 보낸 줄은 서버가 뺀다)
    if (!slips.length) return;
    busy = true; fail("");
    $("#ec-go").disabled = true; $("#ec-close").disabled = true;
    const results = [];
    let stop = null;
    const parts = chunks(slips);
    try {
      for (let i = 0; i < parts.length && !stop; i++) {
        const label = parts.length > 1 ? `${i + 1}/${parts.length} 묶음 ` : "";
        let res = null;
        for (let attempt = 0; attempt < 4; attempt++) {
          progress(`${label}이카운트로 보내는 중…`);
          res = await api.ecount({ action: "send", slips: parts[i], resend: [...view.resend].filter((k) => parts[i].some((s) => key(s) === k)) });
          // 호출 간격 때문에 기다리라고 하면(전표를 만들지 않고 돌아온 것이다) 잠깐 기다렸다가 이어서 보낸다. 길게 기다려야 하면 멈춘다
          if (res.ok || res.reason !== "wait" || res.what !== "save" || !(res.wait_s <= MAX_WAIT_S) || (res.results || []).some((r) => r.status !== "not_sent" && r.status !== "already_sent")) break;
          for (let s = res.wait_s; s > 0; s--) { progress(`${label}이카운트 호출 간격 때문에 ${s}초 기다리는 중…`); await sleep(1000); }
        }
        if (res.settings) settings = res.settings;
        results.push(...(res.results || []));
        if (!res.ok) stop = res;
      }
    } catch (e) {
      // 서버 함수의 답을 받지 못했다: 전표가 만들어졌는지 화면은 알 수 없다. 다시 보내지 않고 사람에게 알린다
      fail(`서버의 답을 받지 못했습니다(${describe(e)}). 전표가 만들어졌는지 알 수 없습니다 — 다시 누르기 전에 기록 탭의 이카운트 전송 이력을 확인해 주세요.`);
    }
    busy = false; progress("");
    $("#ec-close").disabled = false;
    view.results = results;
    renderResults(results, stop, slips.filter((s) => !results.some((r) => key(r) === key(s))));
    render();
    renderHistory();
  }

  function resultHtml(r) {
    if (r.status === "sent") return `<span class="badge ok">보냄</span> ${r.slip_no ? `전표번호 <strong>${esc(r.slip_no)}</strong>` : `<span class="muted small">전표번호는 이카운트에서 확인${r.detail ? ` — ${esc(r.detail)}` : ""}</span>`} <span class="muted small">${esc(r.send_lines)}줄</span>`;
    if (r.status === "failed") return `<span class="badge warn">실패</span> ${esc(SLIP_ERRORS[r.error] || "보내지 못함")}${r.detail ? ` — <span class="small">${esc(r.detail)}</span>` : ""}`;
    if (r.status === "unknown") return `<span class="badge warn">보냈는지 알 수 없음</span> <span class="small">${esc(SLIP_ERRORS[r.error] || "")} — 다시 보내지 않습니다. 이카운트에서 확인한 뒤: </span>${resolveButtons(r.id)}`;
    if (r.status === "already_sent") return `<span class="badge ok">이미 보냄</span>`;
    if (r.status === "changed") return `<span class="badge warn">보낸 뒤 내용이 바뀜 — 보내지 않음</span>`;
    if (r.status === "not_sent") return `<span class="badge warn">보내지 않음</span> <span class="small">아래 사유로 이카운트를 부르지 않았습니다</span>`;
    return `<span class="badge warn">보내지 않음</span> <span class="small">${esc(REJECTED[r.reason] || "")}</span>`;
  }
  const resolveButtons = (id) => (id ? `<span class="ec-resolve" data-ec-resolve="${esc(id)}"><button type="button" class="small" data-exists="1">전표 있음</button> <button type="button" class="small ghost" data-exists="0">전표 없음</button></span>` : "");

  function renderResults(results, stop, skipped) {
    $("#ec-title").textContent = "이카운트로 보내기 — 결과";
    const count = (s) => results.filter((r) => r.status === s).length;
    const bad = results.filter((r) => ["failed", "not_sent", "rejected", "changed"].includes(r.status));
    const head = `<p class="ec-summary" id="ec-result-summary"><strong>보냄 ${esc(count("sent"))}곳</strong>`
      + (count("failed") ? ` · 실패 ${esc(count("failed"))}곳` : "") + (count("unknown") ? ` · 보냈는지 알 수 없음 ${esc(count("unknown"))}곳` : "")
      + (count("not_sent") + skipped.length ? ` · 보내지 않음 ${esc(count("not_sent") + skipped.length)}곳` : "") + `</p>`;
    const why = stop ? `<p class="banner warn" id="ec-stop">${esc(reasonText(stop))}${stop.reason === "halted" || stop.halted ? ` <button type="button" class="small" data-ec-resume>확인했어요 — 다시 켜기</button>` : ""}</p>`
      : settings && settings.halted ? `<p class="banner warn" id="ec-stop">이카운트 오류가 ${esc(settings.max_errors)}번 이어져 멈췄습니다. 실패 사유를 확인하고 고친 뒤 눌러 주세요. <button type="button" class="small" data-ec-resume>확인했어요 — 다시 켜기</button></p>` : "";
    const unknownNote = count("unknown") ? `<p class="hint" style="margin:0"><strong>보냈는지 알 수 없음</strong>은 이카운트의 응답을 받지 못했거나 읽지 못한 전표입니다. 전표가 두 번 생기지 않게 오더노트는 다시 보내지 않습니다. 이카운트 화면에서 그 거래처·납품일의 전표가 있는지 본 뒤 "전표 있음" 또는 "전표 없음"을 눌러 주세요("전표 없음"이면 다음에 보낼 때 다시 나갑니다).</p>` : "";
    const rows = [...results, ...skipped.map((s) => ({ ...s, status: "not_sent" }))].map((r) => `<tr data-ec-slip="${esc(key(r))}" data-status="${esc(r.status)}"><td>${esc(r.client)}</td><td>${esc(day(r.date))}</td><td>${resultHtml(r)}</td></tr>`).join("");
    $("#ec-body").innerHTML = head + why + unknownNote + `<div class="table-wrap ec-table"><table><thead><tr><th>거래처</th><th>납품일</th><th>결과</th></tr></thead><tbody>${rows}</tbody></table></div>`
      + (bad.length ? `<p class="hint" style="margin:0">실패한 거래처는 고친 뒤 "이카운트로 보내기"를 다시 누르면 <strong>실패한 것만</strong> 다시 나갑니다. 급하면 아래에서 엑셀로 받아 이카운트에 올리세요.</p>` : "");
    $("#ec-go").hidden = true;
    const failedClients = new Set([...bad, ...skipped].map((r) => r.client));
    const excel = $("#ec-excel");
    excel.hidden = !failedClients.size || !!state.noDownloads;
    excel.onclick = () => app.downloadErp(failedClients, excel);
    bindBodyButtons();
  }

  /** 미리보기·결과·이력 안의 버튼: 다시 켜기, 전표 있음/없음. */
  function bindBodyButtons(rootEl = $("#ec-body")) {
    rootEl.querySelectorAll("[data-ec-resume]").forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true;
      try { settings = await api.ecountResume(); } catch (e) { fail(describe(e)); }
      if (view && !view.results) renderPreview(); else { const p = b.closest(".banner"); if (p) p.remove(); }
      render(); renderSettings();
    }));
    rootEl.querySelectorAll("[data-ec-resolve] button").forEach((b) => b.addEventListener("click", async () => {
      const wrap = b.closest("[data-ec-resolve]");
      const exists = b.dataset.exists === "1";
      wrap.querySelectorAll("button").forEach((x) => (x.disabled = true));
      try {
        await api.ecountResolveUnknown(Number(wrap.dataset.ecResolve), exists, null);
        wrap.innerHTML = `<span class="muted small">${exists ? "보낸 것으로 적었습니다" : "전표가 없는 것으로 적었습니다 — 다음에 보낼 때 다시 나갑니다"}</span>`;
        if (rootEl !== $("#ec-body")) renderHistory();
        refresh();
      } catch (e) { wrap.innerHTML = `<span class="error small">${esc(describe(e))}</span>`; }
    }));
  }

  // ------------------------------------------------------------ 설정 탭
  const setError = (e) => { const el = $("#ecount-error"); el.textContent = e ? (typeof e === "string" ? e : describe(e)) : ""; el.hidden = !e; };
  const setMsg = (m) => { $("#ecount-msg").textContent = m || ""; };
  const envPick = () => (document.querySelector('input[name="ecount-env"]:checked') || { value: "test" }).value;

  function renderOwner() {
    const s = settings;
    const owner = !!s && !!s.is_owner;
    $("#ecount-owner").hidden = !owner;
    const test = !s || !s.connected ? "" : s.test_ok === true ? ` · 마지막 연결 시험 성공(${when(s.tested_at)})` : s.test_ok === false ? ` · 마지막 연결 시험 실패(${when(s.tested_at)})` : " · 아직 연결 시험을 하지 않았습니다";
    $("#ecount-status").textContent = !s ? "" : !s.connected ? (owner ? "아직 연결하지 않았습니다. 아래에 이카운트의 회사코드·사용자 ID·API 인증키를 넣고 저장한 뒤 연결 시험을 해 보세요." : "아직 연결하지 않았습니다. 연결은 대표가 합니다.")
      : `연결됨 · ${envName(s.env)}${owner ? ` · 인증키 등록됨(끝 네 글자 ${s.key_tail || "?"})` : ""}${test}${s.unknown ? ` · 보냈는지 알 수 없는 전표 ${s.unknown}건(기록 탭에서 확인)` : ""}`;
    $("#ecount-halt").hidden = !(s && s.halted);
    if (s && s.halted) $("#ecount-halt-text").textContent = `이카운트 오류가 ${s.max_errors}번 이어져 멈췄습니다(마지막: ${SLIP_ERRORS[s.halt_reason] || REASONS[s.halt_reason] || s.halt_reason || "오류"}). 원인을 확인한 뒤 다시 켜 주세요. 그동안은 엑셀로 올릴 수 있습니다.`;
    if (!owner) return;
    const active = document.activeElement;
    if (active !== $("#ecount-com")) $("#ecount-com").value = s.com_code || "";
    if (active !== $("#ecount-user")) $("#ecount-user").value = s.user_id || "";
    $("#ecount-key-state").textContent = s.connected ? `— 등록됨(끝 네 글자 ${s.key_tail || "?"}). 바꿀 때만 넣으세요` : "";
    $("#ecount-key").placeholder = s.connected ? "바꿀 때만 입력" : "이카운트에서 발급받은 인증키";
    if (!prodArmed) for (const r of document.querySelectorAll('input[name="ecount-env"]')) r.checked = r.value === (s.connected ? s.env : "test");
    $("#ecount-itemmode").checked = s.item_code_mode === "item";
    $("#ecount-test").disabled = !s.connected;
    $("#ecount-disconnect").hidden = !s.connected;
  }

  /** 설정 화면의 카드를 그린다(app.js 의 renderSettings 가 부른다). */
  async function renderSettings() {
    const card = $("#ecount-card");
    card.hidden = !inWorkspace() || !available;
    if (card.hidden) return;
    setError("");
    try { settings = await api.ecountSettings(); renderOwner(); render(); }
    catch (e) { if (missing(e)) { available = false; card.hidden = true; return; } setError(e); }
  }

  async function saveConnection() {
    const btn = $("#ecount-save");
    const env = envPick();
    // 실서버로 저장할 때는 한 번 더 눌러야 한다(이 순간부터 실제 장부에 전표가 생긴다)
    if (env === "prod" && !(settings && settings.connected && settings.env === "prod") && !prodArmed) {
      btn.textContent = "실서버입니다. 실제 장부에 전표가 생깁니다 — 한 번 더";
      prodArmed = setTimeout(() => { prodArmed = null; btn.textContent = "연결 저장"; }, 6000);
      return;
    }
    clearTimeout(prodArmed); prodArmed = null; btn.textContent = "연결 저장";
    setError(""); setMsg("");
    const com = $("#ecount-com").value.trim(), user = $("#ecount-user").value.trim(), keyValue = $("#ecount-key").value.trim();
    if (!com || !user) return setError("회사코드와 사용자 ID를 넣어 주세요.");
    if (!(settings && settings.connected) && !keyValue) return setError("API 인증키를 넣어 주세요.");
    btn.disabled = true;
    try {
      const r = await api.ecount({ action: "connect", com_code: com, user_id: user, env, item_code_mode: $("#ecount-itemmode").checked ? "item" : "erp", ...(keyValue ? { api_key: keyValue } : {}) });
      settings = r.settings;
      $("#ecount-key").value = "";                       // 넣은 키는 화면에 남기지 않는다
      setMsg("저장했습니다. 연결 시험을 해 보세요.");
      renderOwner(); render();
    } catch (e) { setError(e); }
    finally { btn.disabled = false; }
  }

  async function testConnection() {
    const btn = $("#ecount-test");
    setError(""); setMsg("이카운트에 로그인해 보는 중…");
    btn.disabled = true;
    try {
      const r = await api.ecount({ action: "test" });
      if (r.settings) settings = r.settings;
      if (r.ok) setMsg(r.reused ? "연결됩니다 (조금 전의 로그인 결과를 다시 썼습니다 — 이카운트는 로그인을 자주 받지 않습니다). 전표는 만들지 않았습니다." : "연결됩니다. 로그인에 성공했습니다(전표는 만들지 않았습니다).");
      else { setMsg(""); setError(reasonText(r)); }
      renderOwner(); render();
    } catch (e) { setMsg(""); setError(e); }
    finally { btn.disabled = !(settings && settings.connected); }
  }

  // ------------------------------------------------------------ 기록 탭: 전송 이력
  async function renderHistory() {
    const box = $("#ecount-history");
    if (!box) return;
    if (!inWorkspace() || !available) { box.hidden = true; return; }
    const err = $("#ecount-history-error");
    err.hidden = true;
    try {
      const list = await api.ecountHistory(30);
      box.hidden = !list.length;
      if (!list.length) return;
      const slipText = (s) => {
        const tag = s.kind === "added" ? " (추가분)" : s.kind === "forced" ? " (다시 보냄)" : "";
        const what = s.status === "sent" ? (s.slip_no ? `전표 ${esc(s.slip_no)}` : "보냄") + (s.resolved_by ? ` <span class="muted">(${esc(s.resolved_by)} 확인)</span>` : "")
          : s.status === "failed" ? `<span class="warn-text">실패 — ${esc(SLIP_ERRORS[s.error] || "보내지 못함")}${s.detail ? `: ${esc(s.detail)}` : ""}</span>`
            : s.status === "unknown" ? `<span class="badge warn">보냈는지 알 수 없음</span> ${resolveButtons(s.id)}`
              : s.status === "void" ? `<span class="muted">전표 없음으로 확인${s.resolved_by ? `(${esc(s.resolved_by)})` : ""}</span>` : `<span class="muted">보내는 중…</span>`;
        return `<div class="ec-hist-slip" data-status="${esc(s.status)}">${esc(s.client)} <span class="muted">${esc(day(s.date))} · ${esc(s.lines)}줄${esc(tag)}</span> — ${what}</div>`;
      };
      $("#ecount-history-list").innerHTML = `<div class="table-wrap"><table><thead><tr><th>보낸 때</th><th>누가</th><th>보낸 곳</th><th>결과</th><th>전표</th></tr></thead><tbody>` + list.map((b) => `
        <tr><td>${esc(when(b.at))}</td><td>${esc(b.by)}</td><td>${esc(envName(b.env))}</td>
          <td>보냄 ${esc(b.sent)}건(${esc(b.lines)}줄)${b.failed ? ` · 실패 ${esc(b.failed)}` : ""}${b.unknown ? ` · 알 수 없음 ${esc(b.unknown)}` : ""}${b.sending ? ` · 보내는 중 ${esc(b.sending)}` : ""}${b.void ? ` · 전표 없음 ${esc(b.void)}` : ""}</td>
          <td>${b.slips.map(slipText).join("")}</td></tr>`).join("") + `</tbody></table></div>`;
      bindBodyButtons($("#ecount-history-list"));
    } catch (e) {
      if (missing(e)) { available = false; box.hidden = true; return; }
      err.textContent = `전송 이력을 불러오지 못했습니다: ${describe(e)}`; err.hidden = false;
    }
  }

  function bind() {
    $("#ecount-send").addEventListener("click", open);
    $("#ec-go").addEventListener("click", send);
    $("#ec-close").addEventListener("click", () => { if (!busy) dlg().close(); });
    dlg().addEventListener("cancel", (e) => { if (busy) e.preventDefault(); });           // 보내는 중에는 Esc 로 닫지 않는다
    dlg().addEventListener("close", () => { view = null; refresh(); if (state.view === "history") renderHistory(); });
    $("#ecount-save").addEventListener("click", saveConnection);
    $("#ecount-test").addEventListener("click", testConnection);
    $("#ecount-resume").addEventListener("click", async () => {
      setError("");
      try { settings = await api.ecountResume(); renderOwner(); render(); } catch (e) { setError(e); }
    });
    // 연결 지우기: 두 번 눌러야 한다(저장된 인증키도 지워진다)
    let armed = null;
    $("#ecount-disconnect").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      if (!armed) { btn.textContent = "저장된 인증키도 지워집니다 — 한 번 더"; armed = setTimeout(() => { armed = null; btn.textContent = "연결 지우기"; }, 5000); return; }
      clearTimeout(armed); armed = null; btn.textContent = "연결 지우기";
      setError(""); setMsg("");
      try { settings = await api.ecountDisconnect(); $("#ecount-key").value = ""; setMsg("연결을 지웠습니다. 저장된 인증키도 지웠습니다."); renderOwner(); render(); }
      catch (err) { setError(err); }
    });
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && started) refresh(); });
  }
  bind();

  return {
    /** 작업 화면이 열렸을 때: 연결 상태를 읽는다. */
    start() { started = true; available = true; return refresh(); },
    /** 작업 화면이 닫혔을 때(로그아웃·탈퇴): 화면에 남은 것을 지운다. */
    stop() {
      started = false; settings = null; view = null;
      if (dlg().open) dlg().close();
      for (const id of ["#ecount-env", "#ecount-send", "#ecount-card", "#ecount-history"]) $(id).hidden = true;
      for (const id of ["#ecount-com", "#ecount-user", "#ecount-key"]) $(id).value = "";
      $("#ec-body").innerHTML = "";
    },
    refresh, render, renderSettings, renderHistory,
    /** 연결돼 있으면 "test" | "prod", 아니면 null. */
    connectedEnv: () => (settings && settings.connected ? settings.env : null),
    setupDoc: SETUP_DOC,
  };
}
