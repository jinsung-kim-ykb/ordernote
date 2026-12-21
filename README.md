# 오더노트 (OrderNote) — 식자재 유통사 카톡 주문 입력 도구

식당이 카카오톡으로 보낸 주문("대파 2단, 어제 거 그대로")을 유통사 담당자가 **붙여넣기만 하면**
품목 사전으로 해석해서 **배송표 엑셀 · 피킹리스트 · 거래처 확인서 · 이카운트 업로드 파일**을 만들고,
확신이 없는 줄만 **확인할 줄**로 모아 묻습니다. 식당은 하던 대로 카톡으로 주문하고 아무것도 설치하지 않습니다.

- **식당은 그대로** — 카톡 "대화 내보내기" 텍스트(안드로이드·아이폰·PC·맥)나 메시지 복사본을 그대로 붙여넣습니다. 식당은 앱을 깔지도, 양식을 지키지도 않습니다.
- **유통사도 그대로** — 쓰던 배송표 엑셀을 올리면 그 열 순서·글꼴·테두리 그대로 채워서 내보냅니다(설정 → 내 배송표 서식). 이카운트 업로드 서식도 됩니다.
- **사용할수록 정확해진다** — 확인할 줄에서 고른 표현이 품목 사전의 별칭·단위 환산으로 쌓입니다. 거래처별 별칭도 됩니다.
- **틀리게 넣느니 묻는다** — 사전에 없는 표현, 애매한 후보, 수량 불명확, 수정·취소 표현은 자동 확정하지 않습니다.

두 가지 방식으로 돕니다.

| | 서버 없는 모드 (기본) | 서버 모드 (1단계) |
|---|---|---|
| 켜는 법 | `web/config.js` 의 두 값이 비어 있으면 | `web/config.js` 에 Supabase 주소와 공개 키를 넣으면 |
| 로그인 | 없음 | 이메일 + 비밀번호. 유통사(조직)를 만들거나 초대 코드로 합류 |
| 데이터 | **그 주소·그 브라우저에만** 저장, 백업 파일(JSON)로 옮김 | 서버에 유통사 단위로 저장, 같은 유통사 담당자 여러 명이 어느 PC에서든 같은 데이터로 작업 |
| AI 해석 | 사용자가 Anthropic API 키를 넣음(선택) | 키 입력 없음 — 키는 서버에만 있고 서버가 호출 |

서버 모드의 설치·배포 순서는 아래 [서버 모드](#서버-모드-로그인--서버-저장--서버-쪽-ai-호출)에 있습니다. claude.ai 링크 화면과 `?demo=` 시연은 설정과 상관없이 항상 서버 없이 돕니다.

## 바로 써 보기

| 방법 | 주소 | 특징 |
|---|---|---|
| claude.ai 링크 | 소유자가 공유한 링크 | 설치 없음. AI 해석을 **보는 사람의 claude.ai 계정**으로 호출(키 불필요). 데모·검토용 |
| GitHub Pages | https://jinsung-kim-ykb.github.io/ordernote/ | 고정 주소. 유통사에 주는 공식 주소. AI는 Anthropic API 키(선택) |
| 로컬 | 저장소 폴더에서 `python3 -m http.server` → http://localhost:8000 | 오프라인 |

**Pages 켜기** (한 번만, 저장소 소유자가): 저장소는 Public이어야 합니다(무료 계정의 Private 저장소는 Pages 불가).
1. Settings → Pages → Build and deployment → Source를 **GitHub Actions**로 고릅니다.
2. Actions 탭 → `pages` 워크플로 → Run workflow. 이후에는 `main`에 푸시할 때마다 자동 배포됩니다.
`index.html`을 더블클릭으로 열면 샘플 데이터 파일을 못 읽습니다(서버로 여세요).

## 담당자의 하루 (7pm–1am)

1. **시작**: 처음 열면 "우리 주문 시작(기본 식자재 사전 200개 내장)" / "내 품목 CSV로 시작(이카운트 품목 내보내기 그대로 가능)" / "샘플로 둘러보기" 중 하나.
2. **붙여넣기**: 카톡 방을 하나씩 내보내거나 복사해서 붙여넣습니다. 붙여넣는 즉시 처리됩니다(기본 방식). 같은 방을 다시 붙여넣어도 중복 메시지는 빠지고, 여러 방에 다 나오는 발신자는 "우리 담당자"로 자동 제외됩니다.
3. **확인할 줄**: "처음부터 차례로 확인"을 누르면 한 줄씩 후보 품목(숫자키)·수량을 고릅니다(Enter 확정, Shift+Enter 주문 아님). 비슷한 이름 후보는 미리 골라 두지 않고 사람이 눌러야 하며, 사전에 없으면 "새 품목으로 등록"(확정할 때 만들어짐). 직접 고른 표현만 별칭으로 기억되고, 잘못 고른 건 되돌리면 별칭도 지워집니다.
4. **출력**: 배송표 엑셀(피킹리스트 + 거래처별 시트, 확인필요 노란색), **내 서식 배송표**(올려 둔 엑셀 서식 그대로), 피킹리스트·배송표 인쇄, 이카운트 "판매입력 → 웹자료올리기" 서식 엑셀 또는 붙여넣기용 복사, 확인할 줄 CSV.
   결과 위에는 **아직 주문이 없는 단골**이 떠서 마감 전에 확인 전화를 돌릴 수 있습니다. 요일 기록이 8회 이상 쌓인 거래처는 "이 요일에 2번 이상 주문한 곳"만, 아직 기록이 적은 거래처는 "최근 7일 안에 주문했고 2회 이상 주문한 곳"을 띄웁니다(주 1회 거래처를 매일 잘못 띄우지 않게).
5. **확인서**: 거래처별 확인 문구를 복사해 카톡에 붙여넣습니다. 복사하면 "보냄"으로 표시되고 다음 거래처로 넘어가며, 보낸 뒤 내용이 바뀌면 "다시 보내기"로 표시됩니다. (알림톡 자동 발송은 비즈니스 채널 심사 후)
6. **납품분 확정**: 거래처별 직전 주문이 갱신되어 다음날 "어제 거 그대로"가 풀리고(같은 날을 다시 읽을 때는 확정 전 주문을 참조), 기록에 지표가 쌓이고, 백업 파일이 저장됩니다. 확정 뒤 들어온 주문은 "추가분"으로 표시됩니다.

## 데모 영상 찍기 (자동 재생)
주소 뒤에 파라미터를 붙이면 3주치 기록·거래처·배운 표현이 채워진 상태로 열립니다. 일반 사용자에게는 아무 영향이 없습니다.

| 주소 | 동작 |
|---|---|
| `?demo=seed` | 데이터만 채우고 손으로 클릭 (영상용 수동 시연) |
| `?demo=auto` | 1일차(빠르게): PC 카톡 방 8개 내보내기를 한 번에 붙여넣기 → 6줄만 확인 → 확인서 복사 → 내 서식 배송표 → 확정 → 기록. 2일차(천천히): 새 문장으로 온 주문에서 어제 고른 표현은 묻지 않고(6줄 → 1줄, 남은 1줄은 처음 보는 거래처의 처음 보는 품목), 요일 단골 알림, 품목 사전에 쌓인 별칭까지. 자막 바가 아래에 뜹니다 (약 2분 반) |
| `?demo=auto&speed=1.5` | 1.5배속. `&loop=1`이면 끝나면 처음부터 다시 |
| `?demo=restore` | 데모 전 작업공간으로 되돌리기 |

재생 중 **Esc** 멈춤, **H** 오른쪽 아래 안내 숨김. 데모를 시작하면 기존 작업공간은 브라우저 안에 따로 보관했다가 `restore`로 되돌립니다.

## 기록 화면의 지표 (사업계획 목표)
- **바로 들어간 줄 비율**(자동 처리율) = 묻지 않고 바로 확정된 줄 / 전체 줄 — 목표 85%
- **확인할 줄 비율** = 확정 시점에 남은 줄 / 전체 줄 — 목표 15% 이하
- **하루 처리 시간** = 첫 붙여넣기 ~ 확정, 설정의 "도입 전 소요 시간" 대비 단축률 — 목표 50%
- **학습된 별칭 수** — 사용할수록 자동 처리율이 오르는 근거
샘플 모드의 기록은 실제 통계에 섞이지 않습니다.

## 서버 모드: 로그인 · 서버 저장 · 서버 쪽 AI 호출

유통사 여러 곳이 각자 가입해서, 담당자 여러 명이 어느 PC에서든 같은 데이터로 쓰기 위한 구성입니다. 서버는 [Supabase](https://supabase.com)(로그인·DB·서버 함수)를 쓰고, 화면은 지금처럼 GitHub Pages의 정적 파일입니다. 주문을 읽고 맞추는 로직(`web/core.js`, `web/kakao.js`)은 그대로이고 저장하는 곳과 AI를 부르는 곳만 다릅니다.

### 무엇이 달라지나
- **가입·유통사·초대** — 이메일+비밀번호로 가입하고, 유통사를 새로 만들거나(만든 사람이 대표) 대표가 만든 초대 코드(7일, 1회용, 메일 발송 없음)로 합류합니다. 한 사람은 유통사 한 곳에만 속합니다. 대표는 설정 → 계정·직원에서 초대 코드를 만들고 직원을 내보낼 수 있습니다.
- **서버 저장** — 오래 가는 데이터(품목 사전·거래처·별칭·설정·배송표 서식·기록)와 오늘 작업을 따로 저장합니다. 읽을 때는 항상 `Store.migrate()`로 다시 검증합니다.
- **덮어쓰기 사고 방지** — 저장할 때 내가 본 버전을 같이 보내고, 그 사이 다른 사람이 저장했으면 서버가 거부합니다. 화면은 최신본을 다시 불러오고 "충돌" 알림을 띄우며, 저장되지 않은 내 변경분은 이 브라우저에 보관해 파일로 받을 수 있습니다.
- **누가 작업 중인지** — 오늘 작업은 한 번에 한 창만 편집합니다. 다른 사람이 편집 중이면 이름이 뜨고 주문 처리 화면이 읽기 전용으로 열리며(바뀌는 내용은 5초 안팎으로 따라옴), "내가 이어서 하기"로 넘겨받습니다. 편집 중 표시는 90초 동안 소식이 없으면 풀립니다. 품목 사전·거래처·설정은 누구나 고칠 수 있습니다.
- **밤에 멈추지 않게** — 서버에 닿지 않아도 작업은 이 브라우저에 임시 저장되고("오프라인 — 연결되면 올립니다"), 다시 연결되면 올라갑니다. 화면 위 한 줄에 저장 상태가 보입니다: 저장됨 / 저장 중 / 오프라인 / 충돌.
- **AI 해석** — 설정의 "AI 해석"을 고르면 키 입력 없이 됩니다. 브라우저는 주문 원문·거래처·날짜만 보내고, 프롬프트는 서버 함수가 그 유통사의 품목 사전으로 직접 만듭니다. 유통사당 하루 호출 상한이 있고, 실패하거나 상한을 넘은 주문은 그 주문만 기본(규칙) 방식으로 처리합니다.
- **기존 데이터** — 로그인했는데 서버 작업공간이 비어 있고 이 브라우저에 예전 작업공간이 있으면 "이 브라우저의 데이터를 서버로 올리기"를 한 번 묻습니다. 백업 JSON 내보내기·가져오기는 그대로입니다.
- **약관·탈퇴** — 가입 화면에서 이용약관·개인정보처리방침(초안, `web/legal/`) 동의를 받습니다. 대표는 설정 → 계정·직원 → 탈퇴에서 유통사 데이터를 전부 지우고 탈퇴할 수 있습니다.

### 사람이 직접 할 일 (순서대로)
계정·비밀번호·키가 걸린 일이라 저장소 주인이 직접 합니다. 5번의 명령은 **자기 PC**에서 실행합니다.

1. **Supabase 프로젝트 만들기** — supabase.com 가입 → New project. 리전은 한국과 가까운 곳(예: Northeast Asia (Seoul)). 만들 때 정한 DB 비밀번호는 5번에서 씁니다.
2. **`web/config.js` 에 주소와 공개 키 넣기** — 대시보드 Project Settings → Data API 의 **Project URL** 을 `supabaseUrl` 에, Project Settings → API Keys 의 **Publishable key**(`sb_publishable_…`)를 `supabaseKey` 에 넣고 커밋합니다. 이 둘은 공개해도 되는 값입니다(대시보드 메뉴 이름은 바뀔 수 있습니다 — "Project URL"과 "Publishable key"를 찾으면 됩니다). **secret 키(`sb_secret_…`)·service_role 키·Anthropic 키는 여기에도, 저장소 어디에도 넣지 않습니다.** 이 파일이 `main`에 올라가는 순간 공개 주소가 로그인 화면으로 바뀝니다(데모 주소는 `?demo=auto` 를 붙이면 그대로 재생됩니다).
3. **Anthropic API 키를 Supabase 비밀값으로 등록** — [Claude Console](https://platform.claude.com)에서 API 키를 발급받아(API는 Claude 구독과 별개 제품이라 요금·한도는 직접 확인: https://docs.claude.com/en/api/overview) 대시보드 Edge Functions → Secrets 에 `ANTHROPIC_API_KEY` 로 넣거나, 5번에서 링크한 뒤 터미널에서 `supabase secrets set ANTHROPIC_API_KEY=...` 로 넣습니다. 키를 채팅·이슈·커밋에 붙여넣지 마세요.
4. **로그인 설정** — 대시보드 Authentication → URL Configuration 에서 **Site URL** 을 `https://jinsung-kim-ykb.github.io/ordernote/` 로 바꾸고, **Redirect URLs** 에 같은 주소를 추가합니다(확인 메일·비밀번호 재설정 메일의 링크가 여기로 돌아옵니다). 이메일 확인은 Authentication → Sign In / Providers → Email 의 **Confirm email** 로 켜고 끕니다.
   - **메일 발송 주의**: Supabase 의 기본 메일 발송은 시험용이라 **프로젝트 팀원으로 등록된 주소로만** 메일이 갑니다([문서](https://supabase.com/docs/guides/auth/auth-smtp)). 실제 고객이 확인 메일·비밀번호 재설정 메일을 받으려면 Authentication → Custom SMTP 에 메일 발송 서비스를 연결해야 합니다. 그 전까지 고객 가입을 받으려면 Confirm email 을 꺼 두어야 합니다(이 경우에도 비밀번호 재설정 메일은 가지 않습니다).
5. **마이그레이션 적용과 서버 함수 배포** — [Supabase CLI](https://supabase.com/docs/guides/local-development/cli/getting-started)를 설치하고 저장소 폴더에서:
   ```bash
   supabase login
   ```
   ```bash
   supabase link --project-ref <프로젝트 ID>
   ```
   ```bash
   supabase db push
   ```
   ```bash
   node scripts/sync-shared.mjs --check
   ```
   ```bash
   supabase functions deploy extract
   ```
   `<프로젝트 ID>` 는 Project URL 의 `https://<프로젝트 ID>.supabase.co` 부분입니다. `db push` 는 `supabase/migrations/` 의 SQL 3개를 원격 DB에 적용합니다(CLI 버전에 따라 `--remote` 를 붙이라고 안내하면 붙입니다). `sync-shared --check` 가 "다름"이라고 하면 `node scripts/sync-shared.mjs` 를 돌려 커밋한 뒤 배포합니다.
6. **PR 의 "배포 후 사람이 확인할 것"을 하나씩 확인** — 실제 Supabase·Claude API 가 있어야 확인되는 항목들입니다.
7. **PR 을 확인한 뒤 `main` 에 합치기** — `main` 에 올라가면 Pages 로 자동 배포됩니다.

Supabase 무료 요금제는 7일 동안 사용이 적으면 프로젝트가 멈출 수 있습니다(대시보드에서 다시 켬). 실제 고객이 쓰기 시작하면 유료 요금제로 올려야 합니다.

### 서버 환경변수 (Supabase 비밀값)
| 이름 | 기본값 | 설명 |
|---|---|---|
| `ANTHROPIC_API_KEY` | (필수) | Claude API 키. 서버 함수만 읽습니다. 없으면 AI 해석은 "설정 없음"으로 실패하고 주문은 기본 방식으로 처리됩니다 |
| `ORDERNOTE_MODEL` | `claude-haiku-5-5` | AI 해석에 쓰는 모델 ID |
| `ORDERNOTE_DAILY_LIMIT` | `500` | 유통사당 하루(한국 시간) AI 호출 상한 |

`SUPABASE_URL`·키 묶음·JWT 검증 키는 Supabase 가 서버 함수에 자동으로 넣어 줍니다. 호출 기록(유통사·시각·모델·토큰 수·성공 여부)은 `ai_calls` 테이블에 남습니다(대시보드 Table Editor 에서 확인).

### 서버 쪽 구조
```
web/config.js                 Supabase 주소·공개 키 (비어 있으면 서버 없는 모드)
web/cloud.js                  로그인·RPC 래퍼, 동기화 엔진(버전 충돌·오프라인 임시 저장·편집 중 표시), 서버 AI 추출기
web/account.js                로그인·가입·유통사·초대·직원·탈퇴 화면, 저장 상태·충돌·읽기 전용 표시 (서버 모드에서만 불러옴)
web/legal/                    이용약관·개인정보처리방침 초안 ("초안 — 법률 검토 전")
supabase/migrations/          DB 구조와 RLS 정책(SQL). 대시보드에서 손으로 만든 것에 의존하지 않음
  …_orgs.sql                    유통사·직원·초대, 유통사 삭제·계정 삭제
  …_storage.sql                 workspaces(오래 가는 데이터)·sessions(오늘 작업, 편집 중 표시), 버전 확인 저장
  …_ai_calls.sql                AI 호출 기록과 하루 상한
supabase/functions/extract/   AI 해석 서버 함수(Deno). 로그인한 사용자만 호출
supabase/functions/_shared/   함수의 알맹이(extract-core.mjs)와 web/core.js·store.js 의 복사본(scripts/sync-shared.mjs)
tests/                        DB(RLS) 테스트, 서버 함수 테스트, 화면 통합 테스트(가짜 Supabase + 브라우저 2대)
```
보안: 모든 테이블에 RLS 를 켜고 브라우저는 읽기만(자기 유통사 행), 쓰기는 전부 DB 함수로만 합니다. 서버 함수는 받은 값의 형식을 검증하고 오류에는 오류 이름만 담습니다. `core.js` 나 `store.js` 를 고치면 `node scripts/sync-shared.mjs` 를 돌리고 함수를 다시 배포해야 서버의 프롬프트·검증이 화면과 같아집니다.

## 구조

```
index.html          화면
web/core.js         파서·규칙 엔진·매칭·단위 환산·확인서 (ordernote/*.py 와 같은 로직, 같은 정답셋으로 검증)
web/kakao.js        카톡 내보내기/복사본 파서 (안드로이드·아이폰·PC·맥 CSV), 발신자·방 구분, 메시지 병합·중복 제거
web/store.js        작업공간: 품목 사전·거래처·거래처별 별칭·기록·오늘 작업, 형식 검증(migrate), 백업 JSON. 서버 없는 모드에서는 localStorage 에 저장
web/app.js          화면 로직. window.claude 유무와 web/config.js 로 GitHub Pages(서버 없음/서버 모드) / claude.ai Artifact 환경을 구분
web/build_artifact.py  claude.ai Artifact 용 단일 HTML 생성 (capabilities: sample, downloads)
web/vendor/         Anthropic SDK 번들, ExcelJS, supabase-js (CDN 없이 동작)
ordernote/          Python CLI (원래 데모) — run-windows.bat / run-mac.sh 로 실행
data/, input/       기본 식자재 사전 200개(items_default.csv), 샘플 사전 50개·거래처 5곳·주문 20건(orders.txt = CLI용 기본 형식, orders_kakao.txt = 같은 주문의 PC 카톡 내보내기 원문, 방 8개)·정답셋, 데모 2일차 주문·서식 예시
```
서버 모드에서 더해지는 파일은 위 [서버 쪽 구조](#서버-쪽-구조)에 있습니다.

### 주문 읽는 방법
| | 기본 (규칙) | AI |
|---|---|---|
| 동작 | 품목 사전·별칭에 있는 표현, 수량 단위(단·망·근·박스·kg·판·통·봉·개·반), "어제/평소/지난번 그대로"+수량 변경·제외 | LLM이 메시지를 품목 줄로 구조화(JSON 스키마 검증, 실패 시 재시도 1회) |
| 비용 | 없음, 즉시 | 서버 모드: 서버의 키(유통사당 하루 상한) / 서버 없는 Pages: 사용자의 Anthropic API 키 / claude.ai 링크: 보는 사람 계정 |
| 실패 시 | — | 그 주문은 자동으로 기본 방식으로 처리(밤에 멈추지 않음) |

### 검증
```bash
node web/eval.test.cjs      # 샘플 20건 정답셋: 잘못 매칭 0건
node web/store.test.cjs     # 작업공간·카톡 형식·학습·확정 흐름
python -m ordernote --eval data/expected.json   # CLI 동일 검증
```
서버 모드 테스트(실제 Supabase·Claude API 에는 접속하지 않습니다):
```bash
node web/cloud.test.cjs                # 동기화: 버전 충돌·오프라인·편집 중 표시 (가짜 서버)
node --test tests/extract.test.mjs     # AI 서버 함수: 입력 검증·프롬프트·하루 상한 (가짜 모델)
node --test tests/db.test.mjs          # DB 구조·RLS: 다른 유통사 데이터 차단 등 (PostgreSQL 필요)
node --test tests/e2e/local.e2e.mjs    # 화면: 서버 없는 모드·?demo=·claude.ai 빌드 (Playwright 필요)
node --test tests/e2e/app.e2e.mjs      # 화면: 서버 모드 전체, 브라우저 2대 (PostgreSQL + Playwright, AI 부분은 Deno)
bash scripts/test.sh                   # 위 전부 (없는 도구의 테스트는 건너뜀)
```
- DB 테스트는 일반 PostgreSQL 에 마이그레이션을 적용해 돌립니다(Supabase 전용 부분인 `auth.uid()`·역할은 `tests/db/stub_supabase.sql` 이 흉내). 접속 주소는 `TEST_DATABASE_URL`(데이터베이스를 만들 수 있는 계정). 예: `docker run -d -e POSTGRES_PASSWORD=test -p 5432:5432 postgres:16` 후 `TEST_DATABASE_URL=postgresql://postgres:test@127.0.0.1:5432/postgres`.
- 화면 통합 테스트는 `tests/e2e/fake-supabase.mjs`(인증은 흉내, DB 는 위의 진짜 PostgreSQL + 진짜 마이그레이션)를 띄우고, 서버 함수는 실제 Deno 로 실행하되 Claude API 만 가짜 응답으로 바꿉니다. Playwright: `npm install --no-save playwright && npx playwright install chromium`. Deno 가 없으면 AI 화면 테스트만 건너뜁니다(`DENO_BIN` 으로 경로 지정 가능).
- 손으로 눌러 보려면 `node tests/e2e/fake-supabase.mjs` → http://127.0.0.1:8787 (가입·유통사·초대·저장까지 동작, AI 해석 제외).

## CLI (원래 데모)
`run-windows.bat`(더블클릭) / `bash run-mac.sh` 가 Python 3.11+ 확인 → 가상환경 → 패키지 설치 → 샘플 처리 → `output/` 폴더를 엽니다.
`LLM_API_KEY`를 넣으면 AI 엔진, 없으면 규칙 엔진. 자세한 옵션: `python -m ordernote --help`.

## 범위 밖 (다음 단계)
카카오 비즈니스 채널·챗봇 수신, 알림톡 발송, 이카운트 Open API 직접 입력, 결제, 사진 주문 인식, AI에게 도구를 주는 에이전트 구조, 소셜 로그인, 한 사람이 여러 유통사에 속하는 기능.

상호·데이터는 모두 가상입니다.
