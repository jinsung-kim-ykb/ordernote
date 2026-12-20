// Claude API 호출의 모양(요청 만들기 · 응답 읽기 · 오류 이름 붙이기). SDK 를 직접 부르지 않는 순수한 코드라
// 서버 함수(Deno), 비교 스크립트(Node), 테스트(가짜 응답)가 같은 것을 쓴다.
//
// 호출 자체는 1단계와 같이 Anthropic SDK 의 client.messages.create(params) 로 한다(주소·헤더·버전은 SDK 가 맡는다).
// 이 파일은 그 params 를 만들 뿐이다.
//
//  * 한 번 호출 방식(kind: 'single'): 시스템 규칙 → 품목 마스터(여기까지 캐시) → 주문마다 다른 글. 결과는 JSON 스키마로 받는다.
//  * 도구 방식(kind: 'tools'): 시스템 규칙(+도구 정의까지 캐시) → 대화. 결과는 submit_order 도구 호출로 받는다.
//
// 프롬프트 캐싱은 블록에 cache_control: { type: "ephemeral" } 을 붙여 켠다(기본 5분). 캐시가 맞았는지는 응답 usage 의
// cache_read_input_tokens / cache_creation_input_tokens 로 본다. 접두부가 짧으면(모델별 최소 길이 미만) 오류 없이 캐시 없이 처리된다.
// 공식 문서로 확인하지 못한 세부(effort 와 도구를 같이 쓸 수 있는지, 캐시 단가)는 PR 의 "배포 후 사람이 확인할 것"에 있다.

export const SINGLE_MAX_TOKENS = 16000;   // 1단계와 같다
export const TOOLS_MAX_TOKENS = 4000;     // 도구 방식의 한 번 응답(도구 호출 또는 제출)

const CACHE = { type: "ephemeral" };

/** client.messages.create 에 넘길 값. */
export function messagesParams(req) {
  if (req.kind === "tools") {
    return {
      model: req.model,
      max_tokens: TOOLS_MAX_TOKENS,
      system: [{ type: "text", text: req.system, cache_control: CACHE }],     // 도구 정의 + 시스템 규칙은 모든 주문에서 같다
      tools: req.tools,
      messages: req.messages,
      output_config: { effort: "low" },
    };
  }
  return {
    model: req.model,
    max_tokens: SINGLE_MAX_TOKENS,
    // 품목 마스터를 주문마다 달라지는 글보다 앞에 둔다 — 캐시는 앞부분이 같아야 맞는다
    system: req.cached ? [{ type: "text", text: req.system }, { type: "text", text: req.cached, cache_control: CACHE }] : req.system,
    messages: [{ role: "user", content: req.user }],
    output_config: { effort: "low", format: { type: "json_schema", schema: req.schema } },
  };
}

const int = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

/** 응답에서 우리가 쓰는 것만 꺼낸다. */
export function parseMessage(res) {
  const content = Array.isArray(res && res.content) ? res.content : [];
  const u = (res && res.usage) || {};
  return {
    content,
    text: content.filter((b) => b && b.type === "text").map((b) => b.text).join(""),
    stopReason: res ? res.stop_reason : null,
    usage: {
      input_tokens: int(u.input_tokens), output_tokens: int(u.output_tokens),
      cache_read_input_tokens: int(u.cache_read_input_tokens), cache_creation_input_tokens: int(u.cache_creation_input_tokens),
    },
  };
}

/** 업스트림 오류에 이름을 붙인다. 내용(메시지)은 버린다 — 오류 이름만 밖으로 나간다. */
export function errorCode(e) {
  const status = e && typeof e.status === "number" ? e.status : 0;
  const name = String((e && e.name) || "");
  if (status === 401 || status === 403) return "not_configured";      // 키가 없거나 거절됨
  if (status === 429) return "upstream_busy";
  if (/timeout/i.test(name) || /timed? ?out/i.test(String((e && e.message) || ""))) return "timeout";
  return "upstream_error";
}

/**
 * create(params) → 응답 을 받아, ai-core.mjs 가 쓰는 callModel(req) 로 만든다.
 *   log(code, status) : 서버 로그용. 오류 이름과 상태 코드만 받는다(키·주문 원문은 넘기지 않는다).
 * 실패하면 { code, retry } 가 붙은 Error 를 던진다.
 */
export function makeCallModel(create, log = (_code, _status) => {}) {
  return async (req) => {
    let res;
    try { res = await create(messagesParams(req)); }
    catch (e) {
      const code = errorCode(e);
      log(code, e && typeof e.status === "number" ? e.status : 0);
      throw Object.assign(new Error(code), { code, retry: code === "upstream_error" || code === "upstream_busy" });
    }
    return parseMessage(res);
  };
}
