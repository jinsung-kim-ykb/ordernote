#!/usr/bin/env bash
# 전체 테스트를 차례로 돌린다:  bash scripts/test.sh
#   - 항상: 엔진 정답셋, 작업공간, 동기화, 이카운트 서식(엑셀 결과 고정), 확인서 글(복사 결과 고정), 서버 함수(가짜 모델), 카카오 수신 함수(가짜 요청), 도구를 쓰는 AI 해석기(가짜 모델),
#           이카운트 어댑터·알맹이(가짜 이카운트 서버), 솔라피 어댑터·알림톡 알맹이(가짜 발송 서버), 서버 함수용 복사본 확인
#   - psql 이 있으면: DB 구조·RLS, 서버 자동 처리, 이카운트로 보내기, 확인서 알림톡 보내기 (TEST_DATABASE_URL — 기본 postgresql://ordernote_test:test@127.0.0.1:5432/postgres)
#   - Playwright 가 있으면: 화면 테스트(서버 없는 모드 / 이카운트 엑셀 결과 / 서버 모드). 서버 모드 화면 테스트는 psql 도 필요하다
#   - python + rapidfuzz 가 있으면: CLI 정답셋
# 실제 Supabase 프로젝트·Claude API·이카운트(테스트 서버 포함)·솔라피에는 접속하지 않는다. 어디로도 메시지를 보내지 않는다.
set -uo pipefail
cd "$(dirname "$0")/.."
fail=0
run() { echo; echo "▶ $*"; "$@" || { echo "✗ 실패: $*"; fail=1; }; }
skip() { echo; echo "– 건너뜀: $1"; }

run node web/eval.test.cjs
run node web/store.test.cjs
run node web/cloud.test.cjs
run node web/inbound.test.cjs
run node web/ecount.test.cjs
run node web/confirm.test.cjs
run node scripts/sync-shared.mjs --check
run node --test tests/extract.test.mjs
run node --test tests/kakao-in.test.mjs
run node --test tests/ai-tools.test.mjs
run node --test tests/eval-ai.test.mjs
run node --test tests/ecount-api.test.mjs
run node --test tests/ecount-core.test.mjs
run node --test tests/solapi-api.test.mjs
run node --test tests/notify-core.test.mjs

have_db=0
if command -v psql >/dev/null 2>&1 && psql "${TEST_DATABASE_URL:-postgresql://ordernote_test:test@127.0.0.1:5432/postgres}" -Atc "select 1" >/dev/null 2>&1; then have_db=1; fi
if [ "$have_db" = 1 ]; then
  run node --test tests/db.test.mjs
  run node --test tests/kakao-db.test.mjs
  run node --test tests/auto-db.test.mjs
  run node --test tests/ai-auto-db.test.mjs
  run node --test tests/ecount-db.test.mjs
  run node --test tests/ecount-send-db.test.mjs
  run node --test tests/notify-db.test.mjs
  run node --test tests/notify-send-db.test.mjs
else skip "DB 테스트 (PostgreSQL 에 접속할 수 없음 — TEST_DATABASE_URL 을 지정하세요)"; fi

if node -e "require('playwright')" >/dev/null 2>&1; then
  run node --test tests/e2e/local.e2e.mjs
  run node --test tests/e2e/erp-excel.e2e.mjs
  if [ "$have_db" = 1 ]; then
    run node --test tests/e2e/app.e2e.mjs
    run node --test tests/e2e/kakao.e2e.mjs
    run node --test tests/e2e/auto.e2e.mjs
    run node --test tests/e2e/ecount.e2e.mjs
    run node --test tests/e2e/notify.e2e.mjs
  else skip "서버 모드 화면 테스트 (PostgreSQL 필요)"; fi
else
  skip "화면 테스트 (Playwright 없음 — npm install --no-save playwright && npx playwright install chromium)"
fi

if python3 -c "import rapidfuzz, pydantic" >/dev/null 2>&1; then run python3 -m ordernote --eval data/expected.json; else skip "CLI 정답셋 (pip install -r requirements.txt)"; fi

echo
if [ "$fail" = 0 ]; then echo "모든 테스트 통과"; else echo "실패한 테스트가 있습니다"; fi
exit "$fail"
