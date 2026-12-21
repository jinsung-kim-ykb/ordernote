/* 카카오톡 채널로 받은 메시지 → 붙여넣기와 같은 글.
 *
 * 받은 메시지를 kakao.js 가 읽는 '오더노트 기본 형식'(ours)으로 바꿔서 오늘 작업의 글(session.ordersText) 뒤에 붙인다:
 *
 *     [거래처] [2026-12-20 20:12]
 *     대파 2단, 양파 1망
 *     ---
 *
 * 그래서 받은 주문은 붙여넣은 주문과 똑같은 경로(kakao.js → core.js)를 탄다 — 묶기(mergeGapMin)·중복 제거·납품일 규칙이 그대로 적용된다.
 * kakao.js · core.js 는 고치지 않는다.
 *
 * 받은 글은 남이 쓴 데이터다. 글 안에 이 형식의 머리줄이나 구분선(---)처럼 보이는 줄이 있어도
 * 다른 거래처의 주문으로 읽히지 않게 그 줄 앞에 빈칸을 하나 넣는다(파서는 줄 맨 앞에서만 머리줄·구분선을 알아본다).
 * 브라우저에서는 window.OrderNoteInbound, Node(테스트)에서는 require() 로 쓴다. */
(function (root) {
  "use strict";

  const AT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
  // kakao.js 의 OURS_HEAD 와 같은 모양: [이름] [YYYY-MM-DD HH:MM]
  const LOOKS_LIKE_HEAD = /^\[[^\]]+\]\s*\[\d{4}-\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2}\]/;
  const LOOKS_LIKE_SEP = /^---\s*$/;
  const clean = (s) => String(s ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");

  /** 머리줄의 [ ] 안에 넣을 이름. 대괄호·줄바꿈은 머리줄을 깨므로 빈칸으로 바꾼다. 쓸 수 없으면 "". */
  function senderLabel(clientName) {
    return clean(clientName).replace(/[\[\]\n\t]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  }

  /** 사진·파일 메시지의 머리줄 이름. 거래처 이름과 다른 이름을 써서, 같은 거래처의 글 주문과 한 주문으로 묶이지 않게 한다.
   *  (묶이면 사진 줄이 글 주문 속에 묻혀 '확인 필요'로 나오지 않는다. 이 이름은 화면이 그 거래처의 표시이름에 넣어 같은 거래처로 읽힌다.) */
  const PHOTO_SUFFIX = " · 사진";
  function photoLabel(clientName) {
    const base = senderLabel(clientName).slice(0, 60 - PHOTO_SUFFIX.length).trim();
    return base ? base + PHOTO_SUFFIX : "";
  }

  /** 받은 메시지 1건의 본문을 형식 안에 넣을 수 있는 글로 바꾼다. 사진·파일(kind = photo)은 kakao.js 가 사진으로 알아보는 한 줄로. */
  function bodyText(msg) {
    const body = clean(msg && msg.body);
    if (msg && msg.kind === "photo") {
      const link = body.replace(/\s+/g, " ").trim();
      return link ? `파일: ${link}` : "사진";            // core.js 가 "사진 주문 — 내용을 보고 직접 입력"(확인 필요)으로 보낸다
    }
    return body.split("\n").map((raw) => {
      const line = raw.replace(/\s+$/, "");
      return LOOKS_LIKE_SEP.test(line) || LOOKS_LIKE_HEAD.test(line) ? ` ${line}` : line;
    }).filter((line) => line.trim()).join("\n");
  }

  /**
   * 받은 메시지들을 ours 형식의 글로 바꾼다.
   *   messages : [{ id, sender_id, at: "YYYY-MM-DD HH:MM"(한국 시간), body, kind }]   (kakao_pending 이 주는 모양)
   *   clientOf : 메시지 → 지정된 거래처 이름. 없으면(아직 지정 안 한 발신자) 그 메시지는 건너뛴다.
   * 돌려주는 값: { text, ids: 넣은 메시지 번호, count, labels: Map(머리줄 이름 → 거래처 이름), skipped: 건너뛴 메시지 번호 }
   *   labels 의 머리줄 이름이 거래처 이름과 다르면(대괄호를 뺐거나 사진 메시지) 화면이 그 거래처의 표시이름에 넣어야 같은 거래처로 읽힌다.
   */
  function toOursText(messages, clientOf) {
    const blocks = [], ids = [], skipped = [], labels = new Map();
    for (const m of Array.isArray(messages) ? messages : []) {
      const client = String((clientOf && clientOf(m)) ?? "").trim();
      const label = m && m.kind === "photo" ? photoLabel(client) : senderLabel(client);
      const body = bodyText(m);
      if (!label || !m || !AT.test(String(m.at)) || !body) { if (m) skipped.push(m.id); continue; }
      blocks.push(`[${label}] [${m.at}]\n${body}\n---\n`);
      ids.push(m.id);
      labels.set(label, client);
    }
    return { text: blocks.join(""), ids, count: ids.length, labels, skipped };
  }

  /** 오늘 작업의 글 뒤에 받은 주문 글을 붙인다(앞 글이 줄바꿈으로 끝나지 않으면 줄을 바꾼 뒤에). */
  function appendOrders(existing, added) {
    const cur = String(existing ?? "");
    if (!added) return cur;
    return cur && !cur.endsWith("\n") ? `${cur}\n${added}` : cur + added;
  }

  const api = { toOursText, appendOrders, senderLabel, photoLabel, bodyText };
  root.OrderNoteInbound = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
