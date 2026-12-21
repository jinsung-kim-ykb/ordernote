// 확인서를 알림톡으로 보내기 화면(서버 모드에서만 불러온다 — web/account.js 가 불러온다).
//
//  * 주문 처리 탭: 납품분을 확정한 뒤에만 "확인서 알림톡 보내기"가 보인다. 누르면 미리보기 → 확인 → 보내기 → 거래처별 결과.
//      화면은 "어느 날 확정분의 어느 거래처"만 보낸다. 받는 번호와 글은 서버 함수(notify)가 DB 에 저장된 데이터에서 직접 가져온다 —
//      미리보기에 보이는 글도 서버가 만든 것이고, 보내기는 사람이 미리보기에서 본 것과 같은 것만 나간다.
//  * 설정 탭: 연결(솔라피 API Key·Secret, 채널 ID, 템플릿 ID·본문·변수, 발신번호, 하루 상한) 저장·시험 발송·지우기는 대표만. 키는 입력만 하고 다시 받아 오지 않는다.
//  * 기록 탭: 발송 이력(언제·누가·누구에게·무엇을)과 "보냈는지 알 수 없음"의 확인 처리.
//  * 거래처 탭: 휴대폰 번호 칸의 안내(칸 자체는 app.js 가 그린다).
//
// **접수와 도착은 다르다.** 솔라피가 발송 요청을 받으면 "접수됨(도착 미확인)"으로 보여 준다. 도착 여부는 이 화면에서 알 수 없다(솔라피 화면에서 본다).
// 브라우저는 솔라피를 직접 부르지 않는다. 화면에 넣는 글(거래처 이름·확인서·솔라피가 준 사유)은 전부 esc() 를 거친다.
// 보내는 것은 사람이 누를 때뿐이다 — 확정했다고 자동으로 보내지 않고, 응답을 못 받은 발송을 자동으로 다시 보내지도 않는다.
const Cloud = window.OrderNoteCloud;
const MAX_SEND_MESSAGES = 20;                  // 서버 함수의 MAX_SEND_MESSAGES 와 같다(보내기 한 번에 나가는 알림톡 수)
const VAR_RE = /#\{([^{}]*)\}/g;               // 서버 함수(notify-core.mjs)가 템플릿의 변수를 찾는 식과 같다

// 템플릿 변수에 넣을 수 있는 값(서버 함수의 VALUE_KINDS 와 같다)
const KINDS = [
  ["text", "확인서 전체 (복사하는 글 그대로)"], ["body", "확인서 내용 (머리줄을 뺀 나머지)"], ["distributor", "유통사 이름"], ["client", "거래처 이름"],
  ["date", "납품일 (예: 12/22)"], ["count", "확인된 품목 수"], ["kind", "구분 (주문 / 추가 주문)"],
];
/** 변수 이름을 보고 넣을 값을 짐작한다(사람이 바꿀 수 있다). 짐작이 안 되면 고르게 둔다. */
function guessKind(name) {
  const n = String(name).replace(/\s+/g, "");
  if (/확인서|전체/.test(n)) return "text";
  if (/내용|내역|품목$|주문$/.test(n)) return "body";
  if (/유통|공급|보내는/.test(n)) return "distributor";
  if (/거래처|상호|업체|고객|식당|매장/.test(n)) return "client";
  if (/납품|배송|일자|날짜/.test(n)) return "date";
  if (/수$|건수|개수/.test(n)) return "count";
  if (/구분|종류/.test(n)) return "kind";
  return "";
}
// 검수에 낼 템플릿 초안(docs/ALIMTALK_TEMPLATES.md 와 같은 글). 검수를 통과한 글이 이것과 다르면 통과한 글을 그대로 붙여넣는다
const DRAFTS = {
  a: "[#{유통사명}] 주문 확인 안내\n#{거래처명}님, #{납품일} 납품 #{구분}을 확인했습니다. (확인된 품목 #{품목수}개)\n품목과 수량은 담당자가 따로 안내드립니다. 변경은 이 채널로 회신해 주세요.",
  b: "[#{유통사명}] 주문 확인 안내\n\n#{주문내용}\n\n※ 이 메시지는 주문하신 내용을 확인해 드리는 안내입니다.",
};

// 사람이 읽는 문구
const ERRORS = {
  not_configured: "서버에 알림톡 설정(암호화 비밀값)이 아직 되어 있지 않습니다. 저장소 주인이 서버 비밀값을 넣어야 합니다.",
  invalid_input: "서버가 받아들이지 않는 값이 있습니다.",
  owner_only: "대표만 할 수 있는 일입니다.",
  not_found: "서버에 알림톡 기능이 아직 배포되지 않았습니다.",
  not_connected: "알림톡 연결이 없습니다. 설정에서 대표가 연결해 주세요.",
  not_confirmed: "납품분을 확정한 뒤에 보낼 수 있습니다. (확정이 아직 서버에 저장되지 않았을 수 있습니다 — 잠시 뒤 다시 눌러 주세요.)",
  date_mismatch: "서버에 저장된 확정분의 납품일이 화면과 다릅니다. 저장이 끝난 뒤 다시 눌러 주세요.",
  session_incomplete: "서버에 저장된 오늘 작업에 날짜가 없어 확인서를 만들 수 없습니다. 주문 처리 화면을 한 번 연 뒤 다시 해 주세요.",
  no_distributor: "유통사 이름이 비어 있습니다. 설정 → 기본에서 유통사 이름을 넣어 주세요(확인서 머리줄에 들어갑니다).",
  key_required: "API Key 와 API Secret 을 넣어 주세요.",
  message_not_found: "그 발송 기록을 찾지 못했습니다(이미 처리했을 수 있습니다).",
};
const WHY = {
  pf_id: "카카오톡 채널 ID를 확인해 주세요(빈칸 없이).", template_id: "템플릿 ID를 확인해 주세요(빈칸 없이).", sender: "발신번호는 숫자 8~15자리로 넣어 주세요.",
  template_text: "템플릿 본문을 1~1,000자로 넣어 주세요.", template_variables: "템플릿 본문에 #{변수}가 1~10개 있어야 하고, 변수 이름은 20자 이하여야 합니다.",
  variables: "템플릿의 변수마다 넣을 값을 골라 주세요.", daily_limit: "하루 발송 상한은 1~10,000 사이의 숫자로 넣어 주세요.",
  api_key: "API Key 를 확인해 주세요(8자 이상, 빈칸 없이).", api_secret: "API Secret 을 확인해 주세요(8자 이상, 빈칸 없이).", key_pair: "API Key 와 API Secret 은 함께 넣어 주세요.",
  to: "시험 발송 받을 번호를 확인해 주세요. 휴대폰 번호만 됩니다(010-0000-0000).", too_many: "한 번에 보낼 수 있는 건수를 넘었습니다.",
};
const REASONS = {
  halted: "알림톡 오류가 이어져 멈춰 있습니다. 원인을 확인한 뒤 \"다시 켜기\"를 눌러 주세요.",
  too_many_errors: "최근 한 시간 동안 알림톡 오류가 너무 많아 더 부르지 않습니다. 한 시간쯤 뒤에 다시 해 주세요. 그동안은 확인서를 복사해 직접 보낼 수 있습니다.",
  not_configured: ERRORS.not_configured,
  key_unreadable: "저장된 키를 읽을 수 없습니다(서버 비밀값이 바뀌었을 수 있습니다). 대표가 API Key 와 Secret 을 다시 넣어 주세요.",
  busy: "지금 다른 사람이(또는 다른 창이) 알림톡을 보내는 중입니다. 잠시 뒤 다시 눌러 주세요.",
  stale: "그 사이 발송 기록이 바뀌었습니다. 다시 눌러 주세요.",
  duplicate: "같은 확인서가 이미 나갔거나 나가는 중입니다. 다시 열어 확인해 주세요.",
  not_connected: ERRORS.not_connected,
  auth: "솔라피가 인증을 거절했습니다. 설정의 API Key 와 API Secret 을 확인해 주세요. 남은 것은 보내지 않았습니다.",
  balance: "솔라피 잔액이 부족합니다. 솔라피에서 충전한 뒤 다시 보내 주세요. 남은 것은 보내지 않았습니다.",
  rate_limited: "솔라피가 호출 제한으로 거절했습니다. 잠시 뒤 다시 해 주세요. 남은 것은 보내지 않았습니다.",
  no_response: "솔라피의 응답을 받지 못했습니다. 그 한 건은 나갔는지 알 수 없고, 남은 것은 보내지 않았습니다.",
  unreadable: "솔라피의 응답을 읽지 못했습니다. 그 한 건은 나갔는지 알 수 없고, 남은 것은 보내지 않았습니다.",
  interrupted: "보내는 중에 끊겼습니다. 그 한 건은 나갔는지 알 수 없고, 남은 것은 보내지 않았습니다.",
  test_limit: "오늘 시험 발송 횟수를 다 썼습니다(하루 5번).",
  too_long: "템플릿의 고정 글이 너무 길어 시험 문구를 넣을 수 없습니다.",
};
const REJECTED = {
  no_phone: "휴대폰 번호가 없습니다 — 거래처 화면에서 넣으면 보낼 수 있습니다",
  no_order: "서버에 저장된 그 날 확정분에 없는 거래처입니다(저장이 아직 안 됐을 수 있습니다)",
  unconfirmed: "확정한 줄이 없습니다 — 납품분을 다시 확정하면 보낼 수 있습니다",
  no_text: "확인서를 만들지 못했습니다",
  too_long: "글이 너무 길어 나눠도 보낼 수 없습니다(템플릿에 주문 내용을 넣는 변수가 없거나 9건을 넘습니다) — 복사해서 직접 보내 주세요",
};
const MSG_ERRORS = {
  rejected: "솔라피가 거절함", auth: "인증 실패", balance: "잔액 부족", rate_limited: "호출 제한", no_response: "응답 없음", unreadable: "응답을 읽지 못함",
  interrupted: "보내는 중에 끊김", not_attempted: "앞의 오류로 보내지 않음",
};

export function createNotifyUi(app, server) {
  const { $, esc, state, ON, showError } = app;
  const api = server.api;
  const Confirm = () => window.OrderNoteConfirm;
  const dlg = () => $("#notify-dialog");

  let available = true;            // false = 서버에 5단계 DB 가 아직 없다 → 이 기능을 숨긴다
  let settings = null;             // notify_settings(): { connected, halted, daily_limit, used_today, … , is_owner }
  let started = false, busy = false;
  let view = null;                 // 열려 있는 미리보기: { date, preview, resend:Set, off:Set(보내지 않기로 한 거래처), local: Map(거래처 → 화면의 확인서 해시), results }
  let varPick = {};                // 설정 화면: 변수 이름 → 고른 값의 종류

  const missing = (e) => !!e && (e.status === 404 || e.code === "PGRST202" || e.code === "42883" || e.pg === "42883" || e.code === "not_found");
  const inWorkspace = () => !!server.inApp && !!server.sync && !!state.ws && !!state.ws.settings.onboarded;
  const describe = (e) => {
    if (e && e.code === "invalid_input" && e.why && Object.prototype.hasOwnProperty.call(WHY, e.why)) return WHY[e.why];
    return e && Object.prototype.hasOwnProperty.call(ERRORS, e.code) ? ERRORS[e.code] : Cloud.describeError(e);
  };
  const when = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "" : `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
  const day = (iso) => { const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(String(iso)); return m ? `${+m[1]}/${+m[2]}` : String(iso || ""); };
  const won = (n) => `${Number(n || 0).toLocaleString("ko-KR")}원`;
  const reasonText = (r) => {
    if (r.reason === "daily_limit") return `하루 발송 상한을 넘습니다(오늘 ${r.used ?? "?"}건 보냄 · 상한 ${r.limit ?? "?"}건). 한 건도 보내지 않았습니다. 상한은 대표가 설정에서 바꿀 수 있습니다.`;
    return Object.prototype.hasOwnProperty.call(REASONS, r.reason) ? REASONS[r.reason] : "알림톡을 보내지 못했습니다.";
  };
  const SENDABLE = ["new", "added", "forced"];

  // ------------------------------------------------------------ 보내기 버튼 · 화면 아래 표시
  function render() {
    const on = inWorkspace() && available && !!settings && settings.connected;
    const btn = $("#notify-send");
    // 확정한 뒤에만 보인다(확정 전에는 버튼 자체가 없다)
    btn.hidden = !(on && !!state.result && !!state.ws.session.confirmedAt);
    btn.disabled = busy || !!state.readOnly;
    btn.title = state.readOnly ? "오늘 작업을 편집 중인 사람만 알림톡을 보낼 수 있습니다" : "";
    $("#foot-notify").hidden = !on;
    $("#clients-phone-hint").hidden = !(inWorkspace() && available);
  }

  async function refresh() {
    if (!inWorkspace() || !available) return render();
    try { settings = await api.notifySettings(); }
    catch (e) { if (missing(e)) { available = false; settings = null; } /* 연결 오류는 다음에 다시 */ }
    render();
  }

  // ------------------------------------------------------------ 미리보기
  const fail = (msg) => { const el = $("#nt-error"); el.textContent = msg || ""; el.hidden = !msg; };
  const progress = (msg) => { $("#nt-progress").textContent = msg || ""; };

  /** 화면이 지금 보여 주는 확인서(확정한 줄만)의 해시. 서버가 만든 확인서와 견준다 — 다르면 그 거래처는 보내지 않는다. */
  function localHashes() {
    const out = new Map();
    if (!state.result) return out;
    for (const [client, g] of Confirm().clientRows(ON, state.ws, state.result.resolved)) {
      const c = Confirm().confirmationFor(ON, state.ws, g.rows, client);
      if (c) out.set(client, ON.hashText(c.text));
    }
    ON.setDistributor(state.ws.settings.유통사명, state.ws.settings.confirmFooter);     // app.js 가 정해 둔 것과 같은 값으로 되돌려 둔다
    return out;
  }
  /** 서버의 확인서와 화면의 확인서가 다른가(저장이 덜 됐거나, 서버가 주문을 다르게 읽었다). */
  const differs = (c) => !!c.copy_hash && view.local.get(c.client) !== c.copy_hash;
  /** 이번에 보낼 거래처: 보낼 수 있고, 화면과 같고, 사람이 빼지 않은 것. */
  const chosen = () => (view && view.preview ? view.preview.clients.filter((c) => SENDABLE.includes(c.status) && !differs(c) && !view.off.has(c.client)) : []);

  function priorHtml(c) {
    const p = c.prior;
    if (!p) return "";
    return ` <span class="muted small">(${esc(when(p.at))} ${esc(p.by || "")})</span>` + (p.unknown ? ` <span class="badge warn">보냈는지 알 수 없는 것 ${esc(p.unknown)}건 — 기록 탭에서 확인</span>` : "") + (p.sending ? ` <span class="badge warn">보내는 중 ${esc(p.sending)}건</span>` : "");
  }
  const again = (c, label) => `<label class="nt-resend"><input type="checkbox" data-nt-resend="${esc(c.client)}" ${view.resend.has(c.client) ? "checked" : ""}> ${esc(label)}</label>`;
  const texts = (c) => c.messages.map((m) => `<div class="nt-msg">${m.parts > 1 ? `<span class="badge">${esc(m.part)}/${esc(m.parts)}</span> ` : ""}<span class="muted small">${esc(m.chars)}자</span><pre>${esc(m.text)}</pre></div>`).join("");

  function clientHtml(c) {
    const head = (badge, extra = "") => `<header><strong>${esc(c.client)}</strong> <span class="muted small">${esc(c.phone || "번호 없음")}</span> ${badge}${extra}</header>`;
    const late = c.unconfirmed ? `<p class="hint nt-note">확정한 뒤에 들어온 줄 ${esc(c.unconfirmed)}개는 넣지 않았습니다 — 납품분을 다시 확정하면 "추가분"으로 따로 보낼 수 있습니다.</p>` : "";
    const attr = `class="nt-client" data-nt-client="${esc(c.client)}" data-status="${esc(differs(c) && SENDABLE.includes(c.status) ? "differs" : c.status)}"`;
    if (SENDABLE.includes(c.status)) {
      if (differs(c)) return `<article ${attr}>${head(`<span class="badge warn">화면과 다름 — 보내지 않습니다</span>`)}<p class="hint nt-note">서버가 만든 확인서가 지금 화면의 확인서와 다릅니다. 저장이 끝났는지 확인하고 창을 닫았다가 다시 열어 주세요. 계속 다르면 확인서를 복사해 직접 보내 주세요.</p></article>`;
      const pick = `<label class="nt-pick"><input type="checkbox" data-nt-pick="${esc(c.client)}" ${view.off.has(c.client) ? "" : "checked"}> 보내기</label>`;
      const badge = c.status === "new" ? `<span class="badge add">확인서</span>`
        : c.status === "added" ? `<span class="badge add">추가분만</span> <span class="muted small">앞서 보낸 것에 더해진 줄</span>${priorHtml(c)}`
          : `<span class="badge warn">다시 보냄 — 한 번 더 나갑니다</span>${priorHtml(c)} ${again(c, "다시 보내기")}`;
      return `<article ${attr}>${head(badge, pick)}${texts(c)}${late}</article>`;
    }
    if (c.status === "sent") return `<article ${attr}>${head(`<span class="badge ok">이미 보냄</span>${priorHtml(c)}`, again(c, "다시 보내기"))}${late}</article>`;
    if (c.status === "changed") return `<article ${attr}>${head(`<span class="badge warn">보낸 뒤 내용이 바뀜 — 보내지 않습니다</span>${priorHtml(c)}`)}<p class="hint nt-note">앞서 보낸 줄 ${esc(c.missing || 0)}개가 지금은 없거나 내용이 다릅니다. 바뀐 내용으로 확인서 전체를 한 번 더 보내려면 → ${again(c, "전체 다시 보내기")}</p>${late}</article>`;
    if (c.status === "partial") return `<article ${attr}>${head(`<span class="badge warn">나눠 보낸 것 중 일부만 접수됨 — 보내지 않습니다</span>${priorHtml(c)}`)}<p class="hint nt-note">자동으로 다시 보내지 않습니다. 확인서 전체를 한 번 더 보내려면 → ${again(c, "전체 다시 보내기")}</p></article>`;
    return `<article ${attr}>${head(`<span class="badge warn">보내지 않음</span>`)}<p class="hint nt-note">${esc(REJECTED[c.reason] || "보낼 수 없는 거래처입니다")}</p>${late}</article>`;
  }

  function renderPreview() {
    const p = view.preview;
    $("#nt-title").textContent = "확인서 알림톡 보내기 — 미리보기";
    $("#nt-date").textContent = `${day(view.date)} 납품분`;
    if (!p) { $("#nt-body").innerHTML = ""; $("#nt-go").hidden = true; return; }
    const pick = chosen();
    const n = pick.reduce((s, c) => s + c.messages.length, 0);
    const noPhone = p.clients.filter((c) => c.reason === "no_phone");
    const diff = p.clients.filter((c) => SENDABLE.includes(c.status) && differs(c)).length;
    const head = `<p class="nt-summary" id="nt-summary"><strong>보낼 거래처 ${esc(pick.length)}곳 · 알림톡 ${esc(n)}건 · 예상 요금 약 ${esc(won(Math.round(n * p.unit_price)))}</strong>`
      + (p.totals.sent ? ` · 이미 보낸 거래처 ${esc(p.totals.sent)}곳` : "") + (p.totals.changed ? ` · 보낸 뒤 바뀐 거래처 ${esc(p.totals.changed)}곳` : "")
      + (noPhone.length ? ` · 번호가 없어 빠지는 거래처 ${esc(noPhone.length)}곳` : "") + (diff ? ` · 화면과 달라 빠지는 거래처 ${esc(diff)}곳` : "") + `</p>`
      + `<p class="hint" style="margin:0">아래 글이 식당이 받게 될 알림톡입니다(서버가 저장된 주문으로 만든 것). 예상 요금은 건당 ${esc(p.unit_price)}원(부가세 별도)으로 어림한 값이고 실제 요금은 솔라피에서 확인합니다. 오늘 ${esc(p.limit.used)}건 보냄 · 하루 상한 ${esc(p.limit.max)}건. 알림톡이 실패해도 문자로 대신 보내지 않습니다.</p>`;
    const halt = settings && settings.halted ? `<p class="banner warn" id="nt-halted">${esc(REASONS.halted)} <button type="button" class="small" data-nt-resume>확인했어요 — 다시 켜기</button></p>` : "";
    const over = n > 0 && p.limit.used + n > p.limit.max ? `<p class="banner warn" id="nt-over">하루 발송 상한을 넘습니다(오늘 ${esc(p.limit.used)}건 + 이번 ${esc(n)}건 > 상한 ${esc(p.limit.max)}건). 거래처를 줄이거나, 대표가 설정에서 상한을 바꿔 주세요.</p>` : "";
    const missingBox = noPhone.length ? `<div class="nt-excluded" id="nt-nophone"><strong>휴대폰 번호가 없어 빠지는 거래처 ${esc(noPhone.length)}곳</strong> — ${noPhone.map((c) => esc(c.client)).join(", ")}. 거래처 화면에서 번호를 넣으면 보낼 수 있습니다. 그 전에는 확인서를 복사해 직접 보내 주세요.</div>` : "";
    const rest = p.clients.filter((c) => c.reason !== "no_phone");
    const list = rest.length ? `<div class="nt-list">${rest.map(clientHtml).join("")}</div>` : `<p class="empty">보낼 수 있는 거래처가 없습니다.</p>`;
    $("#nt-body").innerHTML = head + halt + over + missingBox + list;
    const go = $("#nt-go");
    go.hidden = false;
    go.disabled = busy || !n || !!(settings && settings.halted) || p.limit.used + n > p.limit.max;
    go.textContent = n ? `보내기 (${pick.length}곳 · ${n}건 · 약 ${won(Math.round(n * p.unit_price))})` : "보낼 것이 없습니다";
    $("#nt-body").querySelectorAll("[data-nt-resend]").forEach((cb) => cb.addEventListener("change", async () => {
      if (cb.checked) view.resend.add(cb.dataset.ntResend); else view.resend.delete(cb.dataset.ntResend);
      await loadPreview();
    }));
    $("#nt-body").querySelectorAll("[data-nt-pick]").forEach((cb) => cb.addEventListener("change", () => {
      if (cb.checked) view.off.delete(cb.dataset.ntPick); else view.off.add(cb.dataset.ntPick);
      renderPreview();
    }));
    bindBodyButtons();
  }

  /** 서버에 미리보기를 묻는다(솔라피를 부르지 않는다). 무엇이 나가고 무엇이 이미 나갔는지, 식당이 받을 글이 무엇인지는 서버가 정한다. */
  async function loadPreview() {
    fail("");
    busy = true; progress("확인하는 중…");
    try {
      view.preview = await api.notify({ action: "preview", date: view.date, resend: [...view.resend] });
      if (view.preview && view.preview.settings) settings = view.preview.settings;
    } catch (e) { view.preview = null; fail(`미리보기를 만들지 못했습니다: ${describe(e)}`); }
    busy = false; progress("");
    renderPreview();
    render();
  }

  async function open() {
    if (busy || state.readOnly || !state.result || !settings || !settings.connected) return;
    const date = state.ws.session.confirmedDate;
    if (!state.ws.session.confirmedAt || !date) return;
    showError("");
    busy = true; render();
    try {
      // 서버가 확인서를 만드는 재료는 DB 에 저장된 오늘 작업과 거래처다: 방금 고친 것(확정·휴대폰 번호)이 먼저 올라가 있어야 한다
      await app.flushSave();
      if (server.sync && server.sync.hasPending()) { showError("저장이 아직 서버에 올라가지 않았습니다(오프라인?). 저장된 뒤에 알림톡을 보낼 수 있습니다."); return; }
      settings = await api.notifySettings();
      if (!settings.connected) return;
      view = { date, preview: null, resend: new Set(), off: new Set(), local: localHashes(), results: null };
      $("#nt-body").innerHTML = "";
      $("#nt-go").hidden = true;
      if (!dlg().open) dlg().showModal();
    } catch (e) { showError(`알림톡 미리보기를 열지 못했습니다: ${describe(e)}`); return; }
    finally { busy = false; render(); }
    await loadPreview();
  }

  // ------------------------------------------------------------ 보내기
  /** 보낼 거래처를 한 번에 나가는 알림톡 수(20건) 이하의 묶음으로 나눈다. 한 거래처의 나눠 보내는 건들은 한 묶음에 둔다. */
  function chunks(list) {
    const out = [];
    let cur = [], n = 0;
    for (const c of list) {
      if (cur.length && n + c.messages.length > MAX_SEND_MESSAGES) { out.push(cur); cur = []; n = 0; }
      cur.push(c); n += c.messages.length;
    }
    if (cur.length) out.push(cur);
    return out;
  }

  async function send() {
    if (busy || !view || !view.preview) return;
    const list = chosen();
    if (!list.length) return;
    busy = true; fail("");
    $("#nt-go").disabled = true; $("#nt-close").disabled = true;
    const results = [];
    let stop = null, lost = false;
    const parts = chunks(list);
    try {
      for (let i = 0; i < parts.length && !stop; i++) {
        progress(`${parts.length > 1 ? `${i + 1}/${parts.length} 묶음 ` : ""}알림톡을 보내는 중…`);
        // 고른 거래처의 이름과, 미리보기에서 본 것의 표만 보낸다. 번호와 글은 서버가 저장된 데이터에서 가져온다
        const res = await api.notify({ action: "send", date: view.date, clients: parts[i].map((c) => c.client), resend: parts[i].map((c) => c.client).filter((n) => view.resend.has(n)),
          seen: Object.fromEntries(parts[i].map((c) => [c.client, c.token])) });
        if (res.settings) settings = res.settings;
        results.push(...(res.results || []));
        if (!res.ok || res.nothing) stop = res;
      }
    } catch (e) {
      // 서버 함수의 답을 받지 못했다: 나갔는지 화면은 알 수 없다. 다시 보내지 않고 사람에게 알린다
      lost = true;
      fail(`서버의 답을 받지 못했습니다(${describe(e)}). 알림톡이 나갔는지 알 수 없습니다 — 다시 누르기 전에 기록 탭의 알림톡 발송 이력을 확인해 주세요.`);
    }
    busy = false; progress("");
    $("#nt-close").disabled = false;
    view.results = results;
    renderResults(results, stop && stop.reason ? stop : null, list.filter((c) => !results.some((r) => r.client === c.client)), lost);
    render();
    renderHistory();
  }

  const resolveButtons = (id) => (id ? `<span class="nt-resolve" data-nt-resolve="${esc(id)}"><button type="button" class="small" data-went="1">나갔음</button> <button type="button" class="small ghost" data-went="0">나가지 않았음</button></span>` : "");
  const copyButton = (client) => `<button type="button" class="small" data-nt-copy="${esc(client)}">복사해서 직접 보내기</button>`;

  function resultHtml(r) {
    const parts = Array.isArray(r.messages) ? r.messages : [];
    const multi = parts.length > 1 ? ` <span class="muted small">(${esc(parts.length)}건으로 나눠 보냄)</span>` : "";
    const why = r.detail ? ` — <span class="small">${esc(r.detail)}</span>` : "";
    if (r.status === "accepted") return `<span class="badge ok">접수됨</span> <span class="muted small">도착 미확인 — 식당에 도착했는지는 솔라피 화면에서 봅니다</span>${multi}`;
    if (r.status === "failed") return `<span class="badge warn">실패</span> ${esc(MSG_ERRORS[r.error] || "보내지 못함")}${why} ${copyButton(r.client)}`;
    if (r.status === "partial" && !parts.length) return `<span class="badge warn">보내지 않음</span> <span class="small">앞서 나눠 보낸 것 중 일부만 접수됐습니다 — 자동으로 다시 보내지 않습니다</span> ${copyButton(r.client)}`;
    if (r.status === "partial") return `<span class="badge warn">일부만 접수됨</span> <span class="small">나눠 보낸 ${esc(parts.length)}건 중 ${esc(parts.filter((m) => m.status === "accepted").length)}건만 접수됐습니다(${esc(MSG_ERRORS[r.error] || "나머지 실패")})${why}. 자동으로 다시 보내지 않습니다.</span> ${copyButton(r.client)}`;
    if (r.status === "unknown") {
      const ids = parts.filter((m) => m.status === "unknown").map((m) => m.id);
      return `<span class="badge warn">보냈는지 알 수 없음</span> <span class="small">${esc(MSG_ERRORS[r.error] || "")} — 다시 보내지 않습니다. 솔라피 화면이나 식당에 확인한 뒤: </span>${ids.map(resolveButtons).join(" ")} ${copyButton(r.client)}`;
    }
    if (r.status === "already_sent") return `<span class="badge ok">이미 보냄</span>`;
    if (r.status === "preview_changed") return `<span class="badge warn">보내지 않음</span> <span class="small">미리보기를 본 뒤 내용이나 번호가 바뀌었습니다 — 창을 닫았다가 다시 열어 주세요</span>`;
    if (r.status === "not_sent") return `<span class="badge warn">보내지 않음</span> <span class="small">아래 사유로 솔라피를 부르지 않았습니다</span> ${copyButton(r.client)}`;
    if (r.status === "changed" || r.status === "partial_prior") return `<span class="badge warn">보낸 뒤 내용이 바뀜 — 보내지 않음</span>`;
    return `<span class="badge warn">보내지 않음</span> <span class="small">${esc(REJECTED[r.reason] || "")}</span> ${copyButton(r.client)}`;
  }

  function renderResults(results, stop, skipped, lost) {
    $("#nt-title").textContent = "확인서 알림톡 보내기 — 결과";
    const count = (s) => results.filter((r) => r.status === s).length;
    const notSent = count("not_sent") + count("preview_changed") + skipped.length;
    const head = `<p class="nt-summary" id="nt-result-summary"><strong>접수됨 ${esc(count("accepted"))}곳</strong> <span class="muted small">(도착 미확인)</span>`
      + (count("failed") ? ` · 실패 ${esc(count("failed"))}곳` : "") + (count("partial") ? ` · 일부만 접수됨 ${esc(count("partial"))}곳` : "")
      + (count("unknown") ? ` · 보냈는지 알 수 없음 ${esc(count("unknown"))}곳` : "") + (notSent ? ` · 보내지 않음 ${esc(notSent)}곳` : "") + `</p>`;
    const why = stop ? `<p class="banner warn" id="nt-stop">${esc(reasonText(stop))}${stop.reason === "halted" || stop.halted ? ` <button type="button" class="small" data-nt-resume>확인했어요 — 다시 켜기</button>` : ""}</p>`
      : settings && settings.halted ? `<p class="banner warn" id="nt-stop">알림톡 오류가 ${esc(settings.max_errors)}번 이어져 멈췄습니다. 실패 사유를 확인하고 고친 뒤 눌러 주세요. <button type="button" class="small" data-nt-resume>확인했어요 — 다시 켜기</button></p>` : "";
    const note = `<p class="hint" style="margin:0"><strong>접수됨</strong>은 솔라피가 발송 요청을 받았다는 뜻입니다. 식당 휴대폰에 도착했는지는 오더노트가 알 수 없습니다.`
      + (count("unknown") ? ` <strong>보냈는지 알 수 없음</strong>은 응답을 받지 못했거나 읽지 못한 것입니다. 같은 알림톡이 두 번 가지 않게 오더노트는 다시 보내지 않습니다 — 확인한 뒤 "나갔음" 또는 "나가지 않았음"을 눌러 주세요("나가지 않았음"이면 다음에 보낼 때 다시 나갑니다).` : "")
      + (count("failed") + notSent + count("partial") ? ` 실패하거나 보내지 않은 거래처는 고친 뒤 "확인서 알림톡 보내기"를 다시 누르면 <strong>그것만</strong> 나갑니다. 급하면 "복사해서 직접 보내기"로 확인서를 복사해 카톡으로 보내세요.` : "") + `</p>`;
    const rows = [...results, ...skipped.map((c) => ({ client: c.client, status: lost ? "unknown_lost" : "not_sent", messages: [] }))].map((r) =>
      `<tr data-nt-client="${esc(r.client)}" data-status="${esc(r.status)}"><td>${esc(r.client)}</td><td>${r.status === "unknown_lost" ? `<span class="badge warn">알 수 없음</span> <span class="small">서버의 답을 받지 못했습니다 — 기록 탭에서 확인해 주세요</span>` : resultHtml(r)}</td></tr>`).join("");
    $("#nt-body").innerHTML = head + why + note + `<div class="table-wrap nt-table"><table><thead><tr><th>거래처</th><th>결과</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    $("#nt-go").hidden = true;
    bindBodyButtons();
  }

  /** 미리보기·결과·이력 안의 버튼: 다시 켜기, 나갔음/나가지 않았음, 복사해서 직접 보내기. */
  function bindBodyButtons(rootEl = $("#nt-body")) {
    rootEl.querySelectorAll("[data-nt-resume]").forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true;
      try { settings = await api.notifyResume(); } catch (e) { fail(describe(e)); }
      if (view && !view.results) renderPreview(); else { const p = b.closest(".banner"); if (p) p.remove(); }
      render(); renderSettings();
    }));
    rootEl.querySelectorAll("[data-nt-resolve] button").forEach((b) => b.addEventListener("click", async () => {
      const wrap = b.closest("[data-nt-resolve]");
      const went = b.dataset.went === "1";
      wrap.querySelectorAll("button").forEach((x) => (x.disabled = true));
      try {
        await api.notifyResolveUnknown(Number(wrap.dataset.ntResolve), went);
        wrap.innerHTML = `<span class="muted small">${went ? "나간 것으로 적었습니다(다시 보내지 않습니다)" : "나가지 않은 것으로 적었습니다 — 다음에 보낼 때 다시 나갑니다"}</span>`;
        if (rootEl !== $("#nt-body")) renderHistory();
        refresh();
      } catch (e) { wrap.innerHTML = `<span class="error small">${esc(describe(e))}</span>`; }
    }));
    // 알림톡이 안 된 거래처: 창을 닫고 그 거래처의 확인서(복사해서 카톡에 붙여넣는 글)로 바로 간다
    rootEl.querySelectorAll("[data-nt-copy]").forEach((b) => b.addEventListener("click", () => {
      if (busy) return;
      const client = b.dataset.ntCopy;
      if (dlg().open) dlg().close();
      app.showConfirmCard(client);
    }));
  }

  // ------------------------------------------------------------ 설정 탭
  const setError = (e) => { const el = $("#notify-error"); el.textContent = e ? (typeof e === "string" ? e : describe(e)) : ""; el.hidden = !e; };
  const setMsg = (m) => { $("#notify-msg").textContent = m || ""; };
  const setTestMsg = (m) => { $("#notify-test-msg").textContent = m || ""; };
  const templateVars = (text) => { const out = []; for (const m of String(text ?? "").matchAll(VAR_RE)) if (!out.includes(m[1])) out.push(m[1]); return out; };

  /** 템플릿 본문에 든 변수마다 "무엇을 넣을지" 고르는 칸을 그린다. */
  function renderVars() {
    const names = templateVars($("#notify-template").value);
    const box = $("#notify-vars");
    if (!names.length) { box.innerHTML = $("#notify-template").value.trim() ? `<p class="hint">템플릿 본문에 <code>#{변수}</code>가 없습니다. 주문 내용을 넣을 변수가 하나는 있어야 합니다.</p>` : ""; return; }
    for (const n of names) if (!Object.prototype.hasOwnProperty.call(varPick, n)) varPick[n] = guessKind(n);
    box.innerHTML = `<p class="hint" style="margin:8px 0 4px">템플릿의 변수마다 넣을 값을 고르세요. 주문 내용이 길면 "확인서 전체"나 "확인서 내용"이 든 변수를 나눠 여러 건으로 보냅니다.</p>` + names.map((n) => `
      <label class="field notify-var"><span><code>#{${esc(n)}}</code></span>
        <select data-notify-var="${esc(n)}" aria-label="${esc(n)} 에 넣을 값"><option value="">— 고르세요 —</option>${KINDS.map(([k, label]) => `<option value="${esc(k)}" ${varPick[n] === k ? "selected" : ""}>${esc(label)}</option>`).join("")}</select></label>`).join("");
    box.querySelectorAll("[data-notify-var]").forEach((sel) => sel.addEventListener("change", () => { varPick[sel.dataset.notifyVar] = sel.value; }));
  }

  function renderOwner() {
    const s = settings;
    const owner = !!s && !!s.is_owner;
    $("#notify-owner").hidden = !owner;
    const test = !s || !s.connected ? "" : s.test_ok === true ? ` · 마지막 시험 발송 접수됨(${when(s.tested_at)})` : s.test_ok === false ? ` · 마지막 시험 발송 실패(${when(s.tested_at)})` : " · 아직 시험 발송을 하지 않았습니다";
    $("#notify-status").textContent = !s ? "" : !s.connected ? (owner ? "아직 연결하지 않았습니다. 아래에 솔라피의 API Key·Secret, 채널 ID, 템플릿 ID와 본문을 넣고 저장한 뒤 내 번호로 시험 발송을 해 보세요." : "아직 연결하지 않았습니다. 연결은 대표가 합니다.")
      : `연결됨${owner ? ` · API Key 등록됨(끝 네 글자 ${s.key_tail || "?"})` : ""}${test} · 오늘 ${s.used_today}건 보냄(하루 상한 ${s.daily_limit}건)${s.unknown ? ` · 보냈는지 알 수 없는 것 ${s.unknown}건(기록 탭에서 확인)` : ""}`;
    $("#notify-halt").hidden = !(s && s.halted);
    if (s && s.halted) $("#notify-halt-text").textContent = `알림톡 오류가 ${s.max_errors}번 이어져 멈췄습니다(마지막: ${MSG_ERRORS[s.halt_reason] || s.halt_reason || "오류"}). 원인을 확인한 뒤 다시 켜 주세요. 그동안은 확인서를 복사해 직접 보낼 수 있습니다.`;
    if (!owner) return;
    const active = document.activeElement;
    const put = (sel, value) => { if (active !== $(sel)) $(sel).value = value; };
    put("#notify-pf", s.pf_id || ""); put("#notify-template-id", s.template_id || ""); put("#notify-sender", s.sender_no || ""); put("#notify-limit", s.daily_limit || 500);
    if (active !== $("#notify-template") && s.connected) { $("#notify-template").value = s.template_text || ""; varPick = { ...(s.variables || {}) }; }
    renderVars();
    $("#notify-key-state").textContent = s.connected ? `— 등록됨(끝 네 글자 ${s.key_tail || "?"}). 바꿀 때만 Key 와 Secret 을 함께 넣으세요` : "";
    $("#notify-key").placeholder = s.connected ? "바꿀 때만 입력" : "솔라피에서 발급받은 API Key";
    $("#notify-secret").placeholder = s.connected ? "바꿀 때만 입력" : "솔라피에서 발급받은 API Secret";
    $("#notify-test").disabled = !s.connected;
    $("#notify-disconnect").hidden = !s.connected;
  }

  /** 설정 화면의 카드를 그린다(app.js 의 renderSettings 가 부른다). */
  async function renderSettings() {
    const card = $("#notify-card");
    card.hidden = !inWorkspace() || !available;
    if (card.hidden) return;
    setError("");
    try { settings = await api.notifySettings(); renderOwner(); render(); }
    catch (e) { if (missing(e)) { available = false; card.hidden = true; return; } setError(e); }
  }

  async function saveConnection() {
    const btn = $("#notify-save");
    setError(""); setMsg("");
    const key = $("#notify-key").value.trim(), secret = $("#notify-secret").value.trim();
    const names = templateVars($("#notify-template").value);
    if (!$("#notify-pf").value.trim() || !$("#notify-template-id").value.trim()) return setError("카카오톡 채널 ID와 템플릿 ID를 넣어 주세요.");
    if (!$("#notify-template").value.trim()) return setError("템플릿 본문을 넣어 주세요(솔라피에 등록해 검수를 통과한 글 그대로).");
    if (!names.length) return setError(WHY.template_variables);
    if (names.some((n) => !varPick[n])) return setError(WHY.variables);
    if (!(settings && settings.connected) && (!key || !secret)) return setError(ERRORS.key_required);
    if (!key !== !secret) return setError(WHY.key_pair);
    const limit = Number($("#notify-limit").value || 500);
    if (!Number.isInteger(limit) || limit < 1 || limit > 10000) return setError(WHY.daily_limit);
    btn.disabled = true;
    try {
      const r = await api.notify({ action: "connect", pf_id: $("#notify-pf").value.trim(), template_id: $("#notify-template-id").value.trim(), sender: $("#notify-sender").value.trim(),
        template_text: $("#notify-template").value, variables: Object.fromEntries(names.map((n) => [n, varPick[n]])), daily_limit: limit, ...(key ? { api_key: key, api_secret: secret } : {}) });
      settings = r.settings;
      $("#notify-key").value = ""; $("#notify-secret").value = "";      // 넣은 키는 화면에 남기지 않는다
      setMsg("저장했습니다. 내 번호로 시험 발송을 해 보세요.");
      renderOwner(); render();
    } catch (e) { setError(e); }
    finally { btn.disabled = false; }
  }

  let testArmed = null;
  async function testSend() {
    const btn = $("#notify-test");
    const to = $("#notify-test-to").value.trim();
    setError(""); setTestMsg("");
    if (!app.Store.normalizePhone(to)) return setError(WHY.to);
    // 한 번 더 눌러야 나간다: 실제로 1건이 발송되고 요금이 나간다
    if (!testArmed) {
      btn.textContent = "실제로 1건이 발송되고 요금이 나갑니다 — 한 번 더";
      testArmed = setTimeout(() => { testArmed = null; btn.textContent = "시험 발송"; }, 6000);
      return;
    }
    clearTimeout(testArmed); testArmed = null; btn.textContent = "시험 발송";
    btn.disabled = true;
    setTestMsg("시험 발송을 보내는 중…");
    try {
      const r = await api.notify({ action: "test", to });
      if (r.settings) settings = r.settings;
      if (r.ok) setTestMsg(`접수됨 — ${r.to} 로 시험 문구 1건을 솔라피가 접수했습니다. 휴대폰에 실제로 도착했는지 확인해 주세요(오더노트는 도착 여부를 알 수 없습니다).`);
      else {
        setTestMsg("");
        setError(r.status === "unknown" ? `보냈는지 알 수 없습니다(${MSG_ERRORS[r.error] || "응답 없음"}). 다시 보내지 않았습니다 — 휴대폰과 솔라피 화면을 확인해 주세요.`
          : r.status === "failed" ? `시험 발송 실패: ${MSG_ERRORS[r.error] || "보내지 못함"}${r.detail ? ` — ${r.detail}` : ""}` : reasonText(r));
      }
      renderOwner(); render();
    } catch (e) { setTestMsg(""); setError(e); }
    finally { btn.disabled = !(settings && settings.connected); }
  }

  // ------------------------------------------------------------ 기록 탭: 발송 이력
  async function renderHistory() {
    const box = $("#notify-history");
    if (!box) return;
    if (!inWorkspace() || !available) { box.hidden = true; return; }
    const err = $("#notify-history-error");
    err.hidden = true;
    try {
      const list = await api.notifyHistory(30);
      box.hidden = !list.length;
      if (!list.length) return;
      const msgText = (m) => {
        const tag = m.kind === "added" ? " (추가분)" : m.kind === "forced" ? " (다시 보냄)" : m.kind === "test" ? " (시험 발송)" : "";
        const part = m.part_count > 1 ? ` ${m.part_no}/${m.part_count}` : "";
        const what = m.status === "accepted" ? `<span class="badge ok">접수됨</span>` + (m.resolved_by ? ` <span class="muted">(${esc(m.resolved_by)} 확인)</span>` : ` <span class="muted">도착 미확인</span>`)
          : m.status === "failed" ? `<span class="warn-text">실패 — ${esc(MSG_ERRORS[m.error] || "보내지 못함")}${m.detail ? `: ${esc(m.detail)}` : ""}</span>`
            : m.status === "unknown" ? `<span class="badge warn">보냈는지 알 수 없음</span> ${resolveButtons(m.id)}`
              : m.status === "void" ? `<span class="muted">나가지 않은 것으로 확인${m.resolved_by ? `(${esc(m.resolved_by)})` : ""}</span>` : `<span class="muted">보내는 중…</span>`;
        return `<div class="nt-hist-msg" data-status="${esc(m.status)}">${esc(m.client || "시험 발송")} <span class="muted">${m.date ? `${esc(day(m.date))} 납품 · ` : ""}번호 끝 ${esc(m.phone_tail)}${esc(part)}${esc(tag)}</span> — ${what}
          <details><summary>보낸 글 (${esc(m.chars)}자)</summary><pre>${esc(m.body)}</pre></details></div>`;
      };
      $("#notify-history-list").innerHTML = `<div class="table-wrap"><table><thead><tr><th>보낸 때</th><th>누가</th><th>결과</th><th>알림톡</th></tr></thead><tbody>` + list.map((b) => `
        <tr><td>${esc(when(b.at))}</td><td>${esc(b.by)}</td>
          <td>접수됨 ${esc(b.accepted)}건${b.failed ? ` · 실패 ${esc(b.failed)}` : ""}${b.unknown ? ` · 알 수 없음 ${esc(b.unknown)}` : ""}${b.sending ? ` · 보내는 중 ${esc(b.sending)}` : ""}${b.void ? ` · 나가지 않음 ${esc(b.void)}` : ""}</td>
          <td>${b.messages.map(msgText).join("")}</td></tr>`).join("") + `</tbody></table></div>`;
      bindBodyButtons($("#notify-history-list"));
    } catch (e) {
      if (missing(e)) { available = false; box.hidden = true; return; }
      err.textContent = `발송 이력을 불러오지 못했습니다: ${describe(e)}`; err.hidden = false;
    }
  }

  function bind() {
    $("#notify-send").addEventListener("click", open);
    $("#nt-go").addEventListener("click", send);
    $("#nt-close").addEventListener("click", () => { if (!busy) dlg().close(); });
    dlg().addEventListener("cancel", (e) => { if (busy) e.preventDefault(); });           // 보내는 중에는 Esc 로 닫지 않는다
    dlg().addEventListener("close", () => { view = null; refresh(); if (state.view === "history") renderHistory(); });
    $("#notify-save").addEventListener("click", saveConnection);
    $("#notify-test").addEventListener("click", testSend);
    $("#notify-template").addEventListener("input", renderVars);
    for (const k of ["a", "b"]) $(`#notify-draft-${k}`).addEventListener("click", () => { $("#notify-template").value = DRAFTS[k]; varPick = {}; renderVars(); });
    $("#notify-resume").addEventListener("click", async () => {
      setError("");
      try { settings = await api.notifyResume(); renderOwner(); render(); } catch (e) { setError(e); }
    });
    // 연결 지우기: 두 번 눌러야 한다(저장된 키도 지워진다)
    let armed = null;
    $("#notify-disconnect").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      if (!armed) { btn.textContent = "저장된 키도 지워집니다 — 한 번 더"; armed = setTimeout(() => { armed = null; btn.textContent = "연결 지우기"; }, 5000); return; }
      clearTimeout(armed); armed = null; btn.textContent = "연결 지우기";
      setError(""); setMsg("");
      try {
        settings = await api.notifyDisconnect();
        for (const id of ["#notify-key", "#notify-secret", "#notify-pf", "#notify-template-id", "#notify-sender", "#notify-template"]) $(id).value = "";
        varPick = {};
        setMsg("연결을 지웠습니다. 저장된 키도 지웠습니다.");
        renderOwner(); render();
      } catch (err) { setError(err); }
    });
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && started) refresh(); });
  }
  bind();

  return {
    /** 작업 화면이 열렸을 때: 연결 상태를 읽는다. */
    start() { started = true; available = true; return refresh(); },
    /** 작업 화면이 닫혔을 때(로그아웃·탈퇴): 화면에 남은 것을 지운다. */
    stop() {
      started = false; settings = null; view = null; varPick = {};
      if (dlg().open) dlg().close();
      for (const id of ["#notify-send", "#notify-card", "#notify-history", "#foot-notify", "#clients-phone-hint"]) $(id).hidden = true;
      for (const id of ["#notify-key", "#notify-secret", "#notify-pf", "#notify-template-id", "#notify-sender", "#notify-template", "#notify-test-to"]) $(id).value = "";
      $("#nt-body").innerHTML = ""; $("#notify-vars").innerHTML = "";
    },
    refresh, render, renderSettings, renderHistory,
    connected: () => !!(settings && settings.connected),
  };
}
