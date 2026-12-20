// 테스트용: 카카오 챗봇이 스킬 서버로 보내는 요청과 같은 모양의 가짜 요청을 만든다.
// 모양은 카카오 "스킬 응답 형식 가이드"의 요청 예제(bot / intent / action / userRequest / contexts)를 따른다. 실제 카카오 서버에는 접속하지 않는다.

/** 식당 한 곳(user)이 채널에 text 를 보냈을 때의 스킬 요청 본문. */
export function kakaoBody({ user = "kakao-user-garam", text = "대파 2단, 양파 1망", props = {}, utterance } = {}) {
  return {
    bot: { id: "bot-000000000000", name: "새벽들유통 주문" },
    intent: { id: "block-fallback-0000", name: "폴백 블록", extra: { reason: { code: 1, message: "OK" } } },
    action: { id: "action-000000000000", name: "오더노트 주문 접수", params: {}, detailParams: {}, clientExtra: {} },
    userRequest: {
      block: { id: "block-fallback-0000", name: "폴백 블록" },
      user: { id: user, type: "botUserKey", properties: { botUserKey: user, plusfriendUserKey: `pf-${user}`, isFriend: true, ...props } },
      utterance: utterance === undefined ? text : utterance,
      params: { surface: "Kakaotalk.plusfriend" },
      lang: "ko",
      timezone: "Asia/Seoul",
    },
    contexts: [],
  };
}

/** 스킬 응답에서 식당에게 보이는 글. 카카오 응답 형식이 아니면 null. */
export function replyText(body) {
  const out = body && body.version === "2.0" && body.template && Array.isArray(body.template.outputs) ? body.template.outputs : null;
  return out && out.length === 1 && out[0].simpleText && typeof out[0].simpleText.text === "string" ? out[0].simpleText.text : null;
}
