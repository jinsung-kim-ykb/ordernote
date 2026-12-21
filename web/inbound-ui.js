// 카카오톡 채널로 받은 주문 화면(서버 모드에서만 불러온다 — web/account.js 가 불러온다).
//
//  * 주문 처리 탭: 가져오지 않은 받은 주문이 있으면 건수를 보여 주고, 버튼으로 가져온다.
//      가져온 글은 web/inbound.js 가 붙여넣기와 같은 글로 바꿔 오늘 작업의 글 뒤에 붙인다 → 붙여넣은 것과 같은 경로로 읽힌다.
//  * 처음 보는 발신자: 가져오기 전에 어느 거래처인지 지정한다(기존 거래처 / 새 거래처 / 주문 아님 — 차단).
//  * 설정 탭: 스킬 주소 보기·복사, 주소 다시 만들기, 수신 켜기/끄기, 답장 문구, 마지막 수신 시각(대표만) · 발신자 목록(누구나).
//  * 새 주문이 왔는지는 20초마다 건수만 확인한다(주문 처리 화면을 보고 있을 때).
//
// 순서가 중요하다: ① 오늘 작업에 넣는다 → ② 서버 저장이 끝난 것을 확인한다 → ③ 그 다음에 "가져갔다"고 표시한다(kakao_take).
// ③ 이 실패해도 주문은 사라지지 않는다 — 다시 가져오면 같은 메시지는 파서가 한 번만 센다. 반대 순서였다면 저장 실패 때 주문을 잃는다.
// ③ 이 밀린 채로 두면 같은 주문이 두 번 들어갈 수 있는 두 경우를 막는다:
//   - 새로고침·창 닫기로 밀린 표시를 잊었을 때: 작업 화면을 열거나 편집을 넘겨받으면, 서버에 저장된 오늘 작업에 이미 그대로 들어 있는
//     받은 글을 찾아 표시를 마저 남긴다(reconcile).
//   - 표시가 밀린 채 "새 날 시작"을 눌렀을 때: 지우기 직전 오늘 작업에 들어 있던 받은 글은 이미 처리한 것이므로, 글이 지워진 뒤에도
//     표시를 계속 다시 시도한다(beforeNewDay). 이걸 하지 않으면 새 날에 어제 주문이 "받은 주문"으로 다시 보여 두 번 가져갈 수 있다.
// 읽기 전용(다른 사람이 편집 중)으로 연 사람은 가져올 수 없다(버튼을 막고, 서버도 kakao_take 를 거절한다).
// 화면에 넣는 글(받은 글·거래처 이름)은 전부 esc() 를 거친다. 받은 글은 데이터로만 다룬다.
//
// 3단계(서버 자동 처리): 서버가 받은 글을 이미 읽어 둔다. 이 화면은
//  * "서버가 이미 처리함 N건 · 확인 필요 M줄"과 처리 실패를 보여 주고(다시 처리 / 기본 방식으로 넘기기),
//  * 가져올 때 서버가 AI 로 읽어 둔 결과를 오늘 작업의 AI 캐시(session.extracted)에 넣어 AI 를 다시 부르지 않게 한다.
//    넣는 것은 화면이 묶은 주문과 주문 키·본문 해시가 정확히 같은 결과뿐이다(web/inbound.js 의 cacheEntries).
//  * 서버는 오늘 작업을 직접 고치지 않는다 — 결과가 화면에 들어가는 때는 편집 중인 담당자가 가져오기를 누를 때뿐이다.
const Cloud = window.OrderNoteCloud;
const POLL_MS = 20000;
const KICK_MS = 60000;                         // 처리되지 않은 글이 남아 있을 때 서버 함수를 깨우는 간격(안전망)
const MAX_TEXT = 300000;                       // app.js 의 MAX_PASTE 와 같다(오늘 작업의 글 길이 상한)
const SETUP_DOC = "https://github.com/jinsung-kim-ykb/ordernote/blob/main/docs/KAKAO_SETUP.md";
// 거래처 고르기 목록에서 "무엇을 골랐는지"는 option 의 data-kind 로 구분한다(값은 거래처 이름이라 특별한 값과 겹칠 수 있다)
const kindOf = (sel) => (sel.selectedOptions[0] && sel.selectedOptions[0].dataset.kind) || "";

function loadScriptOnce(src, isLoaded) {
  return new Promise((resolve, reject) => {
    if (isLoaded()) return resolve();
    const s = document.createElement("script");
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error(`${src} 불러오기 실패`));
    document.head.appendChild(s);
  });
}

export function createInbound(app, server) {
  const { $, esc, state, Store, ON, CONFIG, showError } = app;
  const api = server.api;
  const Inbound = () => window.OrderNoteInbound;

  let available = true;            // false = 서버에 2단계 DB(마이그레이션)가 아직 없다 → 이 기능을 숨긴다
  let autoAvailable = true;        // false = 서버에 3단계 DB 가 아직 없다 → 자동 처리 표시만 숨긴다(가져오기는 2단계처럼 된다)
  let auto = null;                 // 서버 자동 처리 상태(auto_status): { done, lines, pending_lines, ai, ai_fallback, failed, skipped, waiting, unassigned, running }
  let lastKick = 0, kicking = false;
  let info = { count: 0, unknown_senders: 0, enabled: false };
  let busy = false, timer = null, started = false;
  let panel = null;                // 처음 보는 발신자 지정 창에 띄운 내용: { senders: [{…, messages: []}] }
  let pendingTake = [];            // 오늘 작업에 넣었지만 아직 "가져갔다"고 표시하지 못한 묶음: { ids, marker, force }
                                   //   force = 새 날을 시작해 글이 지워졌어도 표시를 계속 다시 시도한다(이미 처리한 주문)
  let needReconcile = false;       // 작업 화면을 열었거나 편집을 넘겨받았다 → 다음 확인 때 오늘 작업과 받은 글을 한 번 맞춰 본다
  let wasReadOnly = null;
  let settings = null, shownToken = "";   // shownToken: 방금 만든 주소의 토큰. 이 창을 닫으면 사라진다(서버에는 해시만 있다)

  const missing = (e) => !!e && (e.status === 404 || e.code === "PGRST202" || e.code === "42883" || e.pg === "42883");
  const hhmm = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "" : `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
  const shortAt = (at) => { const m = /^\d{4}-(\d{2})-(\d{2}) (\d{2}:\d{2})$/.exec(String(at)); return m ? `${+m[1]}/${+m[2]} ${m[3]}` : ""; };
  const clientNames = () => Object.keys(state.ws?.clients || {}).sort((a, b) => a.localeCompare(b, "ko"));
  const inWorkspace = () => !!server.inApp && !!server.sync && !!state.ws && !!state.ws.settings.onboarded;

  // ------------------------------------------------------------ 주문 처리 탭: 건수 · 가져오기
  function render() {
    if (wasReadOnly === true && !state.readOnly) needReconcile = true;   // 편집을 넘겨받았다: 앞 사람이 표시를 못 남긴 글이 있을 수 있다
    wasReadOnly = !!state.readOnly;
    const box = $("#kakao-in");
    const waiting = new Set(pendingTake.flatMap((p) => p.ids)).size;
    const n = Math.max(0, (info.count || 0) - waiting);
    const show = inWorkspace() && available && n > 0;
    box.hidden = !show;
    if (!show) { if (!busy && panel) closePanel(); return; }
    const unknown = info.unknown_senders || 0;
    $("#kakao-in-text").innerHTML = `<strong>카카오톡 채널로 받은 주문 ${esc(n)}건</strong>${unknown ? ` · 처음 보는 발신자 ${esc(unknown)}명(가져올 때 거래처를 지정합니다)` : ""}`
      + (state.readOnly ? " — 오늘 작업을 편집 중인 사람만 가져올 수 있습니다." : "");
    const btn = $("#kakao-in-import");
    btn.textContent = `받은 주문 ${n}건 가져오기`;
    btn.disabled = busy || state.readOnly;
    btn.hidden = !!state.readOnly;
    $("#kakao-assign-go").disabled = busy || state.readOnly;
    renderAuto();
  }

  // ------------------------------------------------------------ 서버 자동 처리 상태(3단계)
  /** "서버가 이미 처리함 N건 · 확인 필요 M줄" 한 줄과, 처리 실패가 있으면 다시 처리 / 기본 방식으로 넘기기. */
  function renderAuto() {
    const box = $("#kakao-auto");
    const a = auto;
    const any = !!a && (a.done || a.waiting || a.failed || a.skipped || a.unassigned);
    box.hidden = !(autoAvailable && any);
    if (box.hidden) return;
    const parts = [];
    if (a.done) parts.push(`<strong>서버가 이미 처리함 ${esc(a.done)}건 · 확인 필요 ${esc(a.pending_lines)}줄</strong>${a.ai ? ` <span class="muted">(AI로 읽음 ${esc(a.ai)}건 — 가져와도 AI를 다시 부르지 않습니다)</span>` : ""}`);
    if (a.waiting) parts.push(`${a.running || kicking ? "처리 중" : "처리 대기"} ${esc(a.waiting)}건`);
    if (a.unassigned) parts.push(`거래처 지정 대기 ${esc(a.unassigned)}건`);
    if (a.skipped) parts.push(`기본 방식으로 넘긴 주문 ${esc(a.skipped)}건`);
    $("#kakao-auto-text").innerHTML = parts.join(" · ");
    const bad = [];
    if (a.failed) bad.push(`처리 실패 ${a.failed}건`);
    if (a.ai_fallback) bad.push(`AI 대신 기본 방식으로 읽은 주문 ${a.ai_fallback}건`);
    $("#kakao-auto-fail").hidden = !bad.length;
    $("#kakao-auto-fail-text").textContent = bad.join(" · ");
    $("#kakao-auto-retry").disabled = busy || kicking;
    $("#kakao-auto-skip").disabled = busy || kicking;
  }

  /** 서버 함수(auto-process)를 깨워 받아 둔 글을 지금 처리하게 한다. 끝나면 상태를 다시 읽는다. 실패해도 화면을 막지 않는다. */
  async function kick() {
    if (kicking || !autoAvailable) return null;
    kicking = true; lastKick = Date.now();
    renderAuto();
    let out = null;
    try { out = await api.autoRun(); }
    catch (e) { if (e && e.code === "not_found") autoAvailable = false; }     // 서버에 아직 3단계 함수가 없다
    kicking = false;
    try { if (autoAvailable) auto = await api.autoStatus(); } catch { /* 다음 확인 때 다시 */ }
    renderAuto();
    return out;
  }

  /** 서버가 처리를 끝낼 때까지 잠깐 기다린다(거래처를 지정한 직후 가져올 때). 다른 실행이 돌고 있으면(busy) 상태를 몇 번 더 본다. */
  async function settle() {
    if (!autoAvailable) return;
    await kick();
    for (let i = 0; i < 8 && autoAvailable && auto && (auto.waiting > 0 || auto.running); i++) {
      await new Promise((r) => setTimeout(r, 1200));
      try { auto = await api.autoStatus(); } catch { break; }
      if (auto.waiting > 0 && !auto.running) await kick();
    }
  }

  /** 서버에서 건수만 확인한다. 밀린 "가져갔다" 표시가 있으면 먼저 다시 해 본다. */
  async function refresh() {
    if (!inWorkspace() || !available) return render();
    try {
      await retryTake();
      info = await api.kakaoPendingCount();
      if (needReconcile && !(info.count > 0)) needReconcile = false;
      else if (needReconcile && canTake()) {
        needReconcile = false;
        if (await reconcile(currentText(), false)) info = await api.kakaoPendingCount();
      }
    } catch (e) {
      if (missing(e)) available = false;     // 서버에 아직 2단계 DB 가 없다(화면만 먼저 배포된 경우): 조용히 숨긴다
      /* 연결 오류 등은 다음 확인 때 다시 */
    }
    if (available && autoAvailable) {
      try { auto = await api.autoStatus(); }
      catch (e) { if (missing(e)) { autoAvailable = false; auto = null; } }     // 서버에 아직 3단계 DB 가 없다: 2단계처럼만 동작한다
    }
    render();
    renderFootNote();
    // 안전망: 받은 글이 처리되지 않은 채 남아 있으면(수신 직후의 처리가 끊긴 경우) 서버 함수를 깨운다. 자주 부르지 않는다.
    if (autoAvailable && auto && auto.waiting > 0 && !auto.running && !busy && Date.now() - lastKick > KICK_MS) kick();
  }

  function renderFootNote() {
    const el = $("#foot-note");
    const ec = server.ecount && server.ecount.connectedEnv ? server.ecount.connectedEnv() : null;      // 4단계: 이카운트를 연결했으면 그렇게 적는다
    if (el && info.enabled) el.textContent = `카카오톡 채널 수신 켜짐 · 붙여넣기도 그대로 · ${ec ? `이카운트 직접 입력 연결됨(${ec === "prod" ? "실서버" : "테스트 서버"})` : "ERP 직접 연동 없음(엑셀 업로드)"}`;
  }

  const currentText = () => state.ws?.session.ordersText || "";
  /** 지금 "가져갔다"고 표시해도 되는지: 올릴 것이 남아 있지 않고(오늘 작업이 서버에 저장됨), 내가 편집자다. */
  const canTake = () => !!server.sync && !server.sync.hasPending() && server.sync.isEditor;
  /** 오늘 작업에 넣은 글이 서버에 저장됐는지: 저장이 끝났고, 넣은 글이 오늘 작업에 그대로 있다. */
  const savedWith = (marker) => canTake() && currentText().includes(marker);

  async function retryTake() {
    if (!pendingTake.length || !server.sync || server.sync.hasPending()) return;
    const rest = [];
    for (const p of pendingTake) {
      // 넣은 글이 사라졌다(충돌로 되돌려졌거나 비웠다): 서버에 그대로 남겨 둔다. 단 새 날 시작으로 지운 것(force)은 이미 처리한 주문이다
      if (!p.force && !currentText().includes(p.marker)) continue;
      if (!server.sync.isEditor) { rest.push(p); continue; }
      try { await api.kakaoTake(server.clientId, p.ids); } catch { rest.push(p); }
    }
    pendingTake = rest;
  }

  /**
   * 서버가 이미 읽어 둔 결과(auto_results)를 오늘 작업의 AI 캐시(session.extracted)에 넣는다. 돌려주는 값: 넣은 주문 수.
   * 화면이 지금 묶은 주문(state.orders)과 주문 키·본문 해시가 정확히 같은 결과만 넣는다. 이미 캐시에 있는 주문은 건드리지 않는다.
   * 화면의 납품일이 서버가 쓴 날짜와 다르면 날짜만 옮긴다(web/inbound.js 의 rebaseExtracted). 실패해도 가져오기는 계속된다.
   */
  async function useServerResults() {
    if (!autoAvailable || !state.ws) return 0;
    try {
      const rows = await api.autoResults(500);
      const ws = state.ws;
      const put = Inbound().cacheEntries(ON, state.orders, rows, app.aiEngineName(), ws.session.extracted);
      Object.assign(ws.session.extracted, put.entries);
      return put.keys.length;
    } catch (e) {
      if (missing(e)) autoAvailable = false;
      return 0;
    }
  }

  /**
   * 아직 "가져갔다"고 표시되지 않은 받은 글 중, text(오늘 작업의 글)에 가져온 모양 그대로 이미 들어 있는 것을 찾아 표시한다.
   * 가져온 직후 표시가 실패한 채 새로고침했거나, 다른 창에서 가져오다 편집을 넘겨받은 경우를 바로잡는다.
   *   force = false : 오늘 작업이 서버에 저장된 상태에서만 부른다(저장 안 된 글을 근거로 표시하면, 그 글이 되돌려질 때 주문을 잃는다).
   *   force = true  : 새 날 시작 직전의 글. 그 날의 주문은 이미 처리했으므로 글이 지워진 뒤에도 표시를 계속 다시 시도한다.
   * 거래처를 지정한 뒤 바꾼 발신자의 글은 머리줄이 달라져 찾지 못한다(그때는 지금처럼 "받은 주문"에 다시 보인다).
   * 돌려주는 값: 찾은 건수.
   */
  async function reconcile(text, force) {
    if (!String(text || "").trim()) return 0;
    await loadScriptOnce("web/inbound.js", () => !!window.OrderNoteInbound);
    const data = await api.kakaoPending(500);
    const clientOf = new Map(data.senders.map((s) => [s.id, s.client_name]));
    const hay = `\n${text}`;
    const found = [];
    for (const m of notWaiting(data.messages)) {
      const client = clientOf.get(m.sender_id);
      if (!client) continue;                                       // 거래처를 지정하지 않은 발신자의 글은 가져왔을 리 없다
      const conv = Inbound().toOursText([m], () => client);
      const marker = conv.text.trim();
      if (conv.count && hay.includes(`\n${marker}`)) found.push({ ids: conv.ids, marker, force });
    }
    if (!found.length) return 0;
    pendingTake.push(...found);
    await retryTake();
    return found.length;
  }

  /** 받은 메시지를 오늘 작업에 넣는다. 돌려주는 값: 넣은 건수. */
  async function addToSession(messages, clientOf) {
    const ws = state.ws;
    const conv = Inbound().toOursText(messages, clientOf);
    if (!conv.count) return 0;
    const next = Inbound().appendOrders($("#orders").value, conv.text);
    if (next.length > MAX_TEXT) {
      showError(`오늘 작업의 글이 너무 길어 받은 주문 ${conv.count}건을 넣지 못했습니다. 납품분을 확정하고 "새 날 시작"을 한 뒤 다시 가져오세요. 받은 주문은 서버에 그대로 있습니다.`);
      return 0;
    }
    for (const [label, client] of conv.labels) {
      const name = Store.clientNameFor(ws, client);      // 거래처 이름을 바꿨으면 바뀐 이름으로(예전 이름이 표시이름에 남아 있다)
      Store.ensureClient(ws, name, label);               // 없는 거래처면 만든다. 머리줄에 쓴 이름이 거래처 이름과 다르면 표시이름에 넣는다
      ws.session.senders[label] = "order";               // 채널로 온 글은 식당이 보낸 것이다: '우리 담당자'로 추론돼 빠지지 않게 고정한다
    }
    $("#orders").value = next;
    app.parseInput();                                    // 붙여넣었을 때와 같은 경로: 오늘 작업의 글에 반영하고 저장을 건다
    app.renderChrome();
    const aiMode = app.effectiveEngine() !== "rule";
    if (aiMode) await useServerResults();                // 3단계: 서버가 AI 로 읽어 둔 결과를 AI 캐시에 넣는다 → 아래에서 AI 를 다시 부르지 않는다
    await app.process(aiMode ? { cachedOnly: true } : {});   // AI 방식인데 서버 결과가 없는 주문은 붙여넣기처럼 '다시 읽기'를 눌러야 AI 를 부른다
    await app.flushSave();
    const marker = conv.text.trim();
    let taken = false;
    if (savedWith(marker)) {
      try { await api.kakaoTake(server.clientId, conv.ids); taken = true; } catch { /* 아래에서 다시 시도하도록 남긴다 */ }
    }
    if (!taken) pendingTake.push({ ids: conv.ids, marker });
    return conv.count;
  }

  const notWaiting = (messages) => { const w = new Set(pendingTake.flatMap((p) => p.ids)); return messages.filter((m) => !w.has(m.id)); };

  /** "받은 주문 가져오기": 거래처가 지정된 발신자의 글은 바로 넣고, 처음 보는 발신자가 있으면 지정 창을 띄운다. */
  async function importNow() {
    if (busy || state.readOnly || !inWorkspace()) return;
    busy = true; render();
    showError("");
    try {
      await loadScriptOnce("web/inbound.js", () => !!window.OrderNoteInbound);
      await retryTake();
      const data = await api.kakaoPending(200);
      info = { count: data.count, unknown_senders: data.unknown_senders, enabled: data.enabled };
      const senders = new Map(data.senders.map((s) => [s.id, s]));
      const fresh = notWaiting(data.messages);
      const known = fresh.filter((m) => senders.get(m.sender_id)?.client_name);
      const unknown = fresh.filter((m) => !senders.get(m.sender_id)?.client_name);
      const added = known.length ? await addToSession(known, (m) => senders.get(m.sender_id).client_name) : 0;
      if (unknown.length) openPanel(data.senders.filter((s) => !s.client_name).map((s) => ({ ...s, messages: unknown.filter((m) => m.sender_id === s.id) })).filter((s) => s.messages.length));
      else closePanel();
      note(added, unknown.length ? `처음 보는 발신자 ${panel.senders.length}명은 아래에서 거래처를 지정해 주세요.` : "");
    } catch (e) { fail(e); }
    finally { busy = false; await refresh(); }
  }

  function note(added, extra = "") {
    const parts = [];
    if (added) {
      // AI 방식: 서버가 이미 AI 로 읽어 둔 주문은 캐시에 들어가 있다. 캐시에 없는 주문만 '다시 읽기'로 AI 를 부른다.
      const s = state.result && state.result.summary;
      const left = s ? s.orders - s.cachedOrders : 0;
      const tail = app.effectiveEngine() === "rule" ? ""
        : left > 0 ? ` — 서버가 아직 AI로 읽지 않은 ${left}건은 기본 방식으로 보여 줍니다. '다시 읽기'를 누르면 AI로 읽습니다`
          : " — 서버가 이미 AI로 읽어 둔 결과입니다(AI를 다시 부르지 않습니다)";
      parts.push(`받은 주문 ${added}건을 가져왔습니다${tail}.`);
    }
    if (extra) parts.push(extra);
    if (parts.length) $("#progress").textContent = parts.join(" ");
  }
  function fail(e) {
    if (missing(e)) { available = false; return; }
    showError(e && e.code === "not_editor" ? "다른 창이 오늘 작업을 편집 중이라 받은 주문을 가져오지 못했습니다. \"내가 이어서 하기\"를 누른 뒤 다시 가져오세요." : `받은 주문을 가져오지 못했습니다: ${Cloud.describeError(e)}`);
  }

  // ------------------------------------------------------------ 처음 보는 발신자 지정
  function closePanel() { panel = null; $("#kakao-assign").hidden = true; $("#kakao-assign-list").innerHTML = ""; $("#kakao-assign-msg").textContent = ""; }

  const previewHtml = (m) => {
    const body = String(m.body || "").slice(0, 400);
    const what = m.kind === "photo"
      ? `<span class="badge warn">사진·파일 주문 — 담당자 확인</span>${body ? ` <span class="muted small">${esc(body)}</span>` : ""}`
      : `<span class="kakao-body">${esc(body)}${String(m.body || "").length > 400 ? "…" : ""}</span>`;
    return `<div class="kakao-msg"><span class="muted small">${esc(shortAt(m.at))}</span> ${what}</div>`;
  };

  function openPanel(senders) {
    panel = { senders };
    const names = clientNames();
    $("#kakao-assign-list").innerHTML = senders.map((s, i) => `
      <div class="kakao-sender" data-sender="${esc(s.id)}">
        <div class="kakao-who"><strong>처음 보는 발신자 ${esc(i + 1)}</strong> <span class="muted small">받은 글 ${esc(s.messages.length)}건${s.is_friend === true ? " · 채널 친구" : ""} · 처음 온 때 ${esc(hhmm(s.first_seen_at))}</span></div>
        <div class="kakao-msgs">${s.messages.slice(0, 5).map(previewHtml).join("")}${s.messages.length > 5 ? `<div class="muted small">… 외 ${esc(s.messages.length - 5)}건</div>` : ""}</div>
        <div class="row kakao-pick">
          <label class="field"><span>이 발신자는</span>
            <select data-role="client" aria-label="처음 보는 발신자 ${esc(i + 1)}의 거래처">
              <option value="">나중에 정하기 (가져오지 않음)</option>
              <option value="" data-kind="new">새 거래처 만들기…</option>
              ${names.length ? `<optgroup label="기존 거래처">${names.map((n) => `<option value="${esc(n)}" data-kind="client">${esc(n)}</option>`).join("")}</optgroup>` : ""}
              <option value="" data-kind="block">주문 아님 — 차단 (더 받지 않음)</option>
            </select></label>
          <label class="field" data-role="new-wrap" hidden><span>새 거래처 이름</span><input type="text" data-role="new" maxlength="60" autocomplete="off" placeholder="예: 가람식당"></label>
        </div>
      </div>`).join("");
    $("#kakao-assign-list").querySelectorAll('select[data-role="client"]').forEach((sel) => sel.addEventListener("change", () => {
      const wrap = sel.closest(".kakao-sender").querySelector('[data-role="new-wrap"]');
      wrap.hidden = kindOf(sel) !== "new";
      if (kindOf(sel) === "new") wrap.querySelector("input").focus();
    }));
    $("#kakao-assign-msg").textContent = "";
    $("#kakao-assign").hidden = false;
  }

  /** "지정한 거래처로 가져오기": 고른 대로 서버에 지정(또는 차단)하고, 지정된 발신자의 글을 오늘 작업에 넣는다. */
  async function assignAndImport() {
    if (busy || state.readOnly || !panel) return;
    const msgEl = $("#kakao-assign-msg");
    const picks = [];
    for (const row of $("#kakao-assign-list").querySelectorAll(".kakao-sender")) {
      const s = panel.senders.find((x) => String(x.id) === row.dataset.sender);
      const sel = row.querySelector('select[data-role="client"]');
      const kind = kindOf(sel);
      if (!s || !kind) continue;                                   // "나중에 정하기"
      if (kind === "block") { picks.push({ s, block: true }); continue; }
      const name = (kind === "new" ? row.querySelector('input[data-role="new"]').value : sel.value).trim().slice(0, 60);
      if (!name) { msgEl.textContent = "새 거래처 이름을 적어 주세요."; row.querySelector('input[data-role="new"]').focus(); return; }
      picks.push({ s, name });
    }
    if (!picks.length) { msgEl.textContent = "거래처를 하나 이상 지정해 주세요."; return; }
    busy = true; render();
    showError("");
    msgEl.textContent = "가져오는 중…";
    try {
      const clientOf = new Map();
      const toAdd = [];
      let blocked = 0;
      for (const p of picks) {
        if (p.block) { await api.kakaoBlockSender(p.s.id, true); blocked++; continue; }
        const r = await api.kakaoAssignSender(p.s.id, p.name);       // 서버에 기억: 다음 글부터는 이 거래처로 들어온다
        clientOf.set(p.s.id, r.client_name);
        toAdd.push(...p.s.messages);
      }
      // 3단계: 거래처를 모르는 동안 서버는 이 글들을 처리하지 않고 기다렸다. AI 방식이면 지금 서버가 읽게 하고(잠깐 기다린다) 그 결과와 함께 가져온다.
      // 서버가 못 읽으면 2단계처럼 글만 가져온다('다시 읽기'로 AI 를 부를 수 있다).
      if (toAdd.length && app.effectiveEngine() !== "rule") { msgEl.textContent = "서버가 읽는 중…"; await settle(); msgEl.textContent = "가져오는 중…"; }
      const added = toAdd.length ? await addToSession(notWaiting(toAdd), (m) => clientOf.get(m.sender_id)) : 0;
      const done = new Set(picks.map((p) => p.s.id));
      const left = panel.senders.filter((s) => !done.has(s.id));
      if (left.length) openPanel(left); else closePanel();
      note(added, [blocked ? `${blocked}명을 차단했습니다.` : "", left.length ? `아직 지정하지 않은 발신자 ${left.length}명의 글은 남겨 두었습니다.` : ""].filter(Boolean).join(" "));
    } catch (e) { msgEl.textContent = ""; fail(e); }
    finally { busy = false; await refresh(); }
  }

  // ------------------------------------------------------------ 설정 탭
  const kakaoError = (e) => { const el = $("#kakao-error"); el.textContent = e ? (typeof e === "string" ? e : Cloud.describeError(e)) : ""; el.hidden = !e; };
  const skillUrl = (token) => `${String(CONFIG.supabaseUrl || "").replace(/\/+$/, "")}/functions/v1/kakao-in/${token}`;

  function renderOwner() {
    const s = settings;
    const owner = !!s && !!s.is_owner;
    $("#kakao-owner").hidden = !owner;
    $("#kakao-retention").textContent = s ? s.retention_days : 90;
    const last = s && s.last_received_at ? `마지막으로 받은 때 ${hhmm(s.last_received_at)}` : "아직 받은 글이 없습니다";
    $("#kakao-status").textContent = !s ? "" : !s.has_token ? (owner ? "아직 스킬 주소를 만들지 않았습니다. 아래에서 주소를 만든 뒤 연결 안내를 따라 하세요." : "아직 연결하지 않았습니다. 연결은 대표가 합니다.")
      : `${s.enabled ? "수신 켜짐" : "수신 꺼짐"} · ${last}`;
    if (!owner) return;
    const url = $("#kakao-url");
    if (shownToken) {
      url.value = skillUrl(shownToken);
      $("#kakao-url-hint").textContent = "지금 복사해서 챗봇의 스킬 URL 칸에 붙여넣으세요. 이 주소는 이 화면을 닫으면 다시 볼 수 없습니다(서버에는 주소를 알아낼 수 없는 형태로만 남깁니다).";
    } else if (s.has_token) {
      url.value = skillUrl(`••••••••${s.token_tail || ""}`);
      $("#kakao-url-hint").textContent = `주소는 만들 때 한 번만 보여 줍니다(끝 네 글자 ${s.token_tail || ""}, ${hhmm(s.token_created_at)}에 만듦). 잊었거나 새어 나갔으면 "주소 다시 만들기"를 누르고, 챗봇의 스킬 URL도 새 주소로 바꿔 배포하세요. 다시 만들면 지금 주소는 바로 못 씁니다.`;
    } else {
      url.value = "";
      $("#kakao-url-hint").textContent = "\"주소 만들기\"를 누르면 우리 유통사만의 주소가 만들어지고 수신이 켜집니다.";
    }
    $("#kakao-url-copy").disabled = !shownToken;
    if (!rotateArmed) $("#kakao-rotate").textContent = s.has_token ? "주소 다시 만들기" : "주소 만들기";
    $("#kakao-enabled").checked = !!s.enabled;
    $("#kakao-enabled").disabled = !s.has_token;
    if (document.activeElement !== $("#kakao-reply")) $("#kakao-reply").value = s.reply_text || "";
  }

  function renderSenders(list) {
    const box = $("#kakao-senders");
    if (!list.length) { box.innerHTML = `<p class="hint">아직 채널로 글을 보낸 사람이 없습니다.</p>`; return; }
    const owner = !!settings?.is_owner;
    const names = clientNames();
    box.innerHTML = `<div class="table-wrap"><table><thead><tr><th>거래처</th><th>처음 온 때</th><th>마지막</th><th class="num">받은 글</th><th></th></tr></thead><tbody>` + list.map((s) => {
      const opts = [...new Set([...(s.client_name ? [s.client_name] : []), ...names])];
      return `<tr data-sender="${esc(s.id)}" class="${s.blocked ? "excluded-row" : ""}">
        <td><select data-role="client" aria-label="발신자 ${esc(s.id)}의 거래처" ${s.blocked ? "disabled" : ""}>
          <option value="">(지정 안 함)</option>${opts.map((n) => `<option value="${esc(n)}" ${n === s.client_name ? "selected" : ""}>${esc(n)}</option>`).join("")}
        </select>${s.blocked ? ' <span class="badge warn">차단</span>' : ""}</td>
        <td>${esc(hhmm(s.first_seen_at))}</td><td>${esc(hhmm(s.last_seen_at))}</td>
        <td class="num">${esc(s.messages)}${s.pending ? ` <span class="muted small">(안 가져온 것 ${esc(s.pending)})</span>` : ""}</td>
        <td><button type="button" class="ghost small" data-role="block">${s.blocked ? "차단 풀기" : "차단"}</button>
            ${owner ? `<button type="button" class="ghost small danger" data-role="forget">삭제</button>` : ""}</td>
      </tr>`;
    }).join("") + `</tbody></table></div>`;
    box.querySelectorAll("tr[data-sender]").forEach((tr) => {
      const id = Number(tr.dataset.sender);
      const s = list.find((x) => x.id === id);
      tr.querySelector('select[data-role="client"]').addEventListener("change", async (e) => {
        // 거래처를 지정하면 서버가 그 발신자의 글을 처리할 수 있게 된다 → 서버 함수를 한 번 깨운다(기다리지 않는다)
        try { await api.kakaoAssignSender(id, e.target.value); await renderSettings(); await refresh(); if (e.target.value) kick(); } catch (err) { kakaoError(err); }
      });
      tr.querySelector('[data-role="block"]').addEventListener("click", async () => {
        try { await api.kakaoBlockSender(id, !s.blocked); await renderSettings(); await refresh(); } catch (err) { kakaoError(err); }
      });
      const forget = tr.querySelector('[data-role="forget"]');
      if (forget) twice(forget, "받은 글까지 지웁니다 — 한 번 더", async () => {
        try { await api.kakaoForgetSender(id); await renderSettings(); await refresh(); } catch (err) { kakaoError(err); }
      });
    });
  }

  /** 두 번 눌러야 실행되는 버튼(5초 안에 한 번 더). */
  function twice(btn, label, fn) {
    const original = btn.textContent;
    let t = null;
    btn.addEventListener("click", async () => {
      if (!t) { btn.textContent = label; t = setTimeout(() => { t = null; btn.textContent = original; }, 5000); return; }
      clearTimeout(t); t = null; btn.textContent = original;
      btn.disabled = true;
      try { await fn(); } finally { btn.disabled = false; }
    });
  }

  /** 설정 화면의 카드를 그린다(app.js 의 renderSettings 가 부른다). */
  async function renderSettings() {
    const card = $("#kakao-card");
    card.hidden = !inWorkspace() || !available;
    if (card.hidden) return;
    kakaoError("");
    try {
      const [s, list] = await Promise.all([api.kakaoSettings(), api.kakaoSenders()]);
      settings = s;
      renderOwner();
      renderSenders(list);
    } catch (e) {
      if (missing(e)) { available = false; card.hidden = true; return; }
      kakaoError(e);
    }
  }

  // ------------------------------------------------------------ 기록 탭: 오늘 AI 사용량
  const n = (v) => Number(v || 0).toLocaleString("ko-KR");
  /** 기록 화면에 오늘 AI 호출 수와 상한을 보여 준다(app.js 의 showView 가 부른다). 서버에 3단계 DB 가 없으면 숨긴다. */
  async function renderUsage() {
    const el = $("#ai-usage");
    if (!el) return;
    if (!inWorkspace() || !autoAvailable) { el.hidden = true; return; }
    try {
      const u = await api.aiUsageSummary();
      const limit = u.limit != null ? `상한 ${n(u.limit)}건` : "상한은 서버 설정(기본 500건)";
      el.textContent = `오늘 AI 호출 ${n(u.used)}건 / ${limit}`
        + (u.auto ? ` · 그중 서버 자동 처리 ${n(u.auto)}건` : "")
        + (u.used ? ` · 토큰 입력 ${n(u.input_tokens + u.cache_read_tokens)} · 출력 ${n(u.output_tokens)}` : "")
        + (u.tool_calls ? ` · 도구 호출 ${n(u.tool_calls)}번` : "")
        + (u.failed ? ` · 실패 ${n(u.failed)}건(기본 방식으로 처리)` : "")
        + " — 주문 1건을 읽을 때 1건으로 셉니다.";
      el.hidden = false;
    } catch (e) {
      if (missing(e)) autoAvailable = false;
      el.hidden = true;
    }
  }

  let rotateArmed = null;
  function bind() {
    $("#kakao-in-import").addEventListener("click", importNow);
    // 처리 실패(와 AI 대신 기본 방식으로 읽은 주문): 다시 처리 / 기본 방식으로 넘기기
    $("#kakao-auto-retry").addEventListener("click", async () => {
      if (kicking) return;
      showError("");
      try { await api.autoRetry(); await kick(); }
      catch (e) { showError(`다시 처리하지 못했습니다: ${Cloud.describeError(e)}`); }
      await refresh();
    });
    $("#kakao-auto-skip").addEventListener("click", async () => {
      showError("");
      try { await api.autoSkipFailed(); }
      catch (e) { showError(`넘기지 못했습니다: ${Cloud.describeError(e)}`); }
      await refresh();
    });
    $("#kakao-assign-go").addEventListener("click", assignAndImport);
    $("#kakao-assign-close").addEventListener("click", closePanel);
    $("#kakao-rotate").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      // 이미 주소가 있으면 한 번 더 눌러야 한다(다시 만들면 지금 주소는 바로 못 쓰게 된다)
      if (settings?.has_token && !rotateArmed) {
        btn.textContent = "지금 주소는 못 쓰게 됩니다 — 한 번 더";
        rotateArmed = setTimeout(() => { rotateArmed = null; renderOwner(); }, 5000);
        return;
      }
      clearTimeout(rotateArmed); rotateArmed = null;
      btn.disabled = true;
      kakaoError("");
      try {
        const r = await api.kakaoRotateToken();
        shownToken = r.token || "";
        settings = { ...r, token: undefined };
        renderOwner();
        await refresh();
      } catch (err) { kakaoError(err); renderOwner(); }
      finally { btn.disabled = false; }
    });
    $("#kakao-url-copy").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      if (!shownToken) return;
      try { await navigator.clipboard.writeText(skillUrl(shownToken)); btn.textContent = "복사했어요"; }
      catch { $("#kakao-url").select(); btn.textContent = "주소를 골라 두었습니다 — Ctrl+C"; }
      setTimeout(() => { btn.textContent = "주소 복사"; }, 2500);
    });
    $("#kakao-enabled").addEventListener("change", async (e) => {
      kakaoError("");
      try { settings = await api.kakaoUpdateSettings(e.target.checked, null); renderOwner(); await refresh(); }
      catch (err) { kakaoError(err); renderOwner(); }
    });
    const saveReply = async (text) => {
      kakaoError("");
      const msg = $("#kakao-reply-msg");
      try { settings = await api.kakaoUpdateSettings(null, text); $("#kakao-reply").value = settings.reply_text; msg.textContent = "저장했습니다."; setTimeout(() => { msg.textContent = ""; }, 2500); renderOwner(); }
      catch (err) { msg.textContent = ""; kakaoError(err); }
    };
    $("#kakao-reply-save").addEventListener("click", () => saveReply($("#kakao-reply").value));
    $("#kakao-reply-reset").addEventListener("click", () => saveReply(settings?.default_reply || "주문 접수했습니다. 확인 후 안내드리겠습니다."));
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && started) refresh(); });
  }
  bind();

  return {
    /** 작업 화면이 열렸을 때: 건수를 확인하고, 그 뒤로 주기적으로 확인한다. */
    start() {
      started = true; available = true; autoAvailable = true; lastKick = 0; needReconcile = true;
      clearInterval(timer);
      timer = setInterval(() => { if (document.visibilityState === "visible" && state.view === "inbox") refresh(); }, POLL_MS);
      return refresh();
    },
    /** 작업 화면이 닫혔을 때(로그아웃·탈퇴). 방금 만든 주소도 화면에서 지운다. */
    stop() {
      started = false;
      clearInterval(timer); timer = null;
      info = { count: 0, unknown_senders: 0, enabled: false }; pendingTake = []; settings = null; shownToken = ""; auto = null;
      needReconcile = false; wasReadOnly = null;
      closePanel();
      $("#kakao-in").hidden = true;
      $("#kakao-auto").hidden = true;
      if ($("#ai-usage")) $("#ai-usage").hidden = true;
      $("#kakao-card").hidden = true;
      $("#kakao-url").value = "";
    },
    /**
     * "새 날 시작"으로 오늘 작업의 글을 지우기 직전에 부른다(app.js). 기다리지 않아도 된다.
     * 지울 글에 들어 있는 받은 글은 이미 처리한 주문이므로, "가져갔다" 표시가 밀려 있으면 글이 지워진 뒤에도 계속 다시 시도한다.
     * (밀린 표시를 잊은 채 새로고침했던 글도 여기서 서버의 받은 글과 맞춰 찾는다.)
     */
    beforeNewDay() {
      if (!inWorkspace() || !available || !server.sync) return Promise.resolve();
      const text = currentText();
      for (const p of pendingTake) if (text.includes(p.marker)) p.force = true;
      needReconcile = false;
      return reconcile(text, true).catch(() => { /* 연결 오류: 이 창에서 밀린 것은 위에서 표시해 두었다 */ });
    },
    refresh, render, renderSettings, renderUsage,
    setupDoc: SETUP_DOC,
  };
}
