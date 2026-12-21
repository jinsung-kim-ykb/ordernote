-- 오더노트 5단계: 확인서를 알림톡으로 보내기
--
--  * notify_connections: 유통사별 발송 대행사(솔라피) 연결 — 채널 ID·템플릿 ID·발신번호·템플릿 본문·변수 짝·하루 상한·연속 오류·실행 자리표. 유통사당 한 행.
--                        채널·템플릿을 유통사마다 따로 두는 구조다(유통사 각자의 채널로 보낸다).
--  * notify_secrets:     솔라피 API Key 와 API Secret 의 **암호문**. 서버 함수만 읽는다. 브라우저 역할은 이 표를 읽을 수 없다.
--  * notify_messages:    보낸(보내려던) 알림톡 한 건이 한 행 — 누구에게(거래처·번호 끝 4자리) 무엇을(식당이 받는 글) 언제 누가 보냈고 결과가 무엇인지.
--                        같은 확인서를 두 번 보내지 않는 근거(지문)이기도 하다.
--  * notify_calls:       솔라피를 부른 기록(성공 여부·오류 이름·걸린 시간). 키·전화번호·글은 남기지 않는다.
--
-- 원칙 (1~4단계와 같다)
--  * 모든 테이블에 RLS 를 켠다. 브라우저(authenticated)는 테이블에 직접 쓰지 못한다. 쓰기는 전부 아래 함수(RPC)로만 한다.
--  * 연결 설정은 대표만 바꾼다. 키는 서버 함수(notify)가 암호화해서 넘긴 암호문만 저장한다 — 평문 키는 DB 에 오지 않는다.
--  * 솔라피를 부르는 일은 서버 함수만 한다. 그때 쓰는 함수(notify_context · notify_begin_send …)는 service_role 만 실행할 수 있고,
--    유통사는 서버 함수가 검증한 로그인 사용자 ID 로 DB 가 정한다(인자로 유통사 번호를 받아 남의 연결을 쓰는 길이 없다).
--  * 같은 확인서를 두 번 보내지 않는다: 유통사 단위 자리표(한 번에 한 발송) + 순번(seq)이 같을 때만 자리를 잡는 조건부 저장 + 지문의 유일 색인.
--    보내기 전에 '보내는 중' 행을 먼저 적는다 → 응답을 못 받았으면 '보냈는지 알 수 없음'으로 남고, 사람이 확인하기 전에는 다시 보내지 않는다.
--  * 상태 'accepted' 는 **솔라피가 접수했다**는 뜻이다. 식당 휴대폰에 도착했는지는 이 표에 없다(도착 결과를 받는 방법을 확인하지 못해 만들지 않았다).
--  * 받는 사람의 전화번호는 이 표들에 저장하지 않는다(끝 4자리만). 번호는 작업공간(workspaces)의 거래처에만 있다.
--  * 유통사를 지우면 on delete cascade 로 연결·키·발송 기록이 함께 지워진다. 연결을 지우면 키도 지워진다.
--  * 기존 표의 데이터를 지우거나 바꾸지 않는다.

-- ------------------------------------------------------------ 테이블
create table public.notify_connections (
  org_id uuid primary key references public.orgs (id) on delete cascade,
  provider text not null default 'solapi' check (provider = 'solapi'),
  key_tail text not null default '' check (char_length(key_tail) <= 4),        -- API Key 끝 4자(화면에서 "어느 키인지" 알아보는 용도)
  pf_id text not null check (char_length(pf_id) between 1 and 100 and pf_id !~ '[[:cntrl:][:space:]]'),              -- 카카오톡 채널 ID(솔라피의 pfId)
  template_id text not null check (char_length(template_id) between 1 and 100 and template_id !~ '[[:cntrl:][:space:]]'),   -- 검수를 통과한 템플릿 ID
  sender_no text not null default '' check (sender_no ~ '^[0-9]{0,15}$'),      -- 발신번호(숫자만). 비어 있으면 요청에 넣지 않는다
  template_text text not null check (char_length(template_text) between 1 and 1000),   -- 솔라피에 등록한 템플릿 본문(#{변수} 포함). 미리보기와 길이 계산에 쓴다
  variables jsonb not null default '{}'::jsonb check (jsonb_typeof(variables) = 'object'),   -- { 템플릿 변수 이름: 넣을 값의 종류 }
  daily_limit integer not null default 500 check (daily_limit between 1 and 10000),      -- 하루(한국 시간) 발송 상한
  errors integer not null default 0,        -- 이어진 오류 수(접수되면 0)
  halted_at timestamptz,           -- 오류가 이어져 멈춘 시각. null = 멈추지 않음
  halt_reason text,
  tested_at timestamptz, test_ok boolean, test_error text,    -- 마지막 시험 발송
  seq bigint not null default 0,   -- 발송 기록이 바뀔 때마다 +1. 계획을 세운 뒤 바뀌었으면 자리를 주지 않는다
  lease_id uuid, lease_until timestamptz, lease_batch uuid,    -- 지금 보내는 중인 발송
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid
);

create table public.notify_secrets (
  org_id uuid primary key references public.notify_connections (org_id) on delete cascade,
  key_cipher text not null check (char_length(key_cipher) between 20 and 2000),          -- 암호화된 API Key
  secret_cipher text not null check (char_length(secret_cipher) between 20 and 2000),    -- 암호화된 API Secret
  updated_at timestamptz not null default now()
);

create table public.notify_messages (
  id bigint generated always as identity primary key,
  org_id uuid not null references public.orgs (id) on delete cascade,
  batch_id uuid not null,          -- 한 번의 발송(사람이 "보내기"를 한 번 누른 것)
  purpose text not null default 'confirm' check (purpose in ('confirm', 'test')),     -- confirm = 주문 확인서, test = 대표의 시험 발송
  delivery_date date,              -- 확정한 납품일(시험 발송이면 null)
  client_name text not null default '' check (char_length(client_name) <= 60),         -- 거래처(시험 발송이면 '')
  phone_tail text not null check (phone_tail ~ '^[0-9]{4}$'),                          -- 받는 번호의 끝 4자리. 번호 전체는 저장하지 않는다
  kind text not null default 'full' check (kind in ('full', 'added', 'forced', 'test')),
    -- full = 처음 보내는 확인서, added = 보낸 뒤 늘어난 줄만("추가분"), forced = 사람이 "다시 보내기"를 고름, test = 시험 발송
  part_no integer not null default 1 check (part_no between 1 and 20),
  part_count integer not null default 1 check (part_count between 1 and 20),           -- 길어서 나눠 보낸 건수(1/2, 2/2)
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),                    -- sha256(유통사 · 거래처 · 납품일 · 식당이 받는 글)
  basis jsonb not null default '{}'::jsonb check (jsonb_typeof(basis) = 'object'),     -- 이 확인서에 담긴 주문 줄: { 줄 키: 그 줄의 내용 }. "추가분"·"보낸 뒤 바뀜"을 가린다
  body text not null check (char_length(body) between 1 and 1100),                     -- 식당이 받는 글(템플릿에 변수를 채운 것)
  chars integer not null default 0,
  status text not null default 'sending' check (status in ('sending', 'accepted', 'failed', 'unknown', 'void')),
    -- sending = 보내는 중, accepted = 솔라피가 접수함(도착은 확인하지 못함), failed = 솔라피가 거절함(나가지 않음) 또는 부르지 않음,
    -- unknown = 보냈는지 알 수 없음, void = 사람이 "가지 않았다"고 확인함
  error text,                      -- 오류 이름
  detail text,                     -- 솔라피가 알려 준 사유(키·전화번호는 지우고 넣는다)
  http_status integer,
  sent_by uuid,
  sent_by_name text not null default '',
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  resolved_by uuid, resolved_by_name text, resolved_at timestamptz             -- '알 수 없음'을 사람이 확인한 기록
);
create index notify_messages_lookup_idx on public.notify_messages (org_id, delivery_date, client_name);
create index notify_messages_recent_idx on public.notify_messages (org_id, created_at desc);
-- 같은 확인서(같은 지문)는 한 번만: 보내는 중·접수됨·알 수 없음인 것이 이미 있으면 같은 것을 또 넣을 수 없다.
-- 사람이 "다시 보내기"를 고른 것(forced)만 예외다. 실패했거나 사람이 "가지 않았다"고 확인한 것은 다시 보낼 수 있다.
create unique index notify_messages_once_idx on public.notify_messages (org_id, fingerprint)
  where purpose = 'confirm' and kind <> 'forced' and status in ('sending', 'accepted', 'unknown');

create table public.notify_calls (
  id bigint generated always as identity primary key,
  org_id uuid not null references public.orgs (id) on delete cascade,
  at timestamptz not null default now(),
  kind text not null check (kind in ('confirm', 'test')),
  ok boolean not null,
  error text,
  http_status integer,
  duration_ms integer,
  batch_id uuid,
  message_id bigint,
  user_id uuid
);
create index notify_calls_org_at_idx on public.notify_calls (org_id, at desc);

-- ------------------------------------------------------------ RLS
alter table public.notify_connections enable row level security;
alter table public.notify_secrets enable row level security;
alter table public.notify_messages enable row level security;
alter table public.notify_calls enable row level security;

-- 연결과 키: 정책이 하나도 없고 권한도 주지 않는다 → 브라우저 역할은 조회 자체를 못 한다. 화면은 notify_settings() 가 주는 것만 본다.
-- 발송 기록·호출 기록: 자기 유통사 행을 읽기만 한다.
create policy notify_messages_select_own on public.notify_messages for select to authenticated
  using (org_id = (select app_private.current_org()));
create policy notify_calls_select_own on public.notify_calls for select to authenticated
  using (org_id = (select app_private.current_org()));

revoke all on public.notify_connections, public.notify_secrets, public.notify_messages, public.notify_calls from anon, authenticated;
grant select on public.notify_messages, public.notify_calls to authenticated;
grant all on public.notify_connections, public.notify_secrets, public.notify_messages, public.notify_calls to service_role;

-- ------------------------------------------------------------ 도우미
-- 오류가 이만큼 이어지면 멈추고 사람에게 알린다.
create function app_private.notify_max_errors() returns integer
language sql immutable set search_path = '' as $$ select 3 $$;

-- 한 시간 안의 오류가 이만큼이면 "다시 켜기"를 눌러도 더 부르지 않는다.
create function app_private.notify_max_errors_per_hour() returns integer
language sql immutable set search_path = '' as $$ select 15 $$;

-- 시험 발송은 유통사당 하루(한국 시간) 이만큼까지(시험 발송은 대표가 넣은 번호로 나간다 — 아무 번호로 계속 보내는 통로가 되지 않게).
create function app_private.notify_max_tests_per_day() returns integer
language sql immutable set search_path = '' as $$ select 5 $$;

-- 발송 기록(식당이 받은 글 포함)을 보관하는 기간.
create function app_private.notify_retention() returns interval
language sql immutable set search_path = '' as $$ select interval '90 days' $$;

-- 오늘(한국 시간)이 시작된 시각.
create function app_private.notify_today_start() returns timestamptz
language sql stable set search_path = '' as $$
  select date_trunc('day', now() at time zone 'Asia/Seoul') at time zone 'Asia/Seoul'
$$;

-- 오늘 보낸 건수: 솔라피에 넘어갔거나 넘어갔을 수 있는 것(보내는 중·접수됨·알 수 없음). 거절된 것과 사람이 "가지 않았다"고 확인한 것은 세지 않는다.
-- 주의: security definer 가 아니다. 아래 함수(유통사를 정한 뒤) 안에서만 쓰인다.
create function app_private.notify_used_today(p_org uuid, p_purpose text) returns integer
language sql stable set search_path = '' as $$
  select count(*)::integer from public.notify_messages m
   where m.org_id = p_org and m.purpose = p_purpose and m.created_at >= app_private.notify_today_start()
     and (p_purpose = 'test' or m.status in ('sending', 'accepted', 'unknown'))
$$;

-- 화면에 보여 줄 연결 상태. 키·암호문은 들어가지 않는다. 채널 ID·템플릿·키 끝자리는 대표에게만.
create function app_private.notify_settings_json(p_org uuid, p_owner boolean) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'connected', c.org_id is not null,
    'provider', c.provider,
    'key_tail', case when p_owner then c.key_tail end,
    'pf_id', case when p_owner then c.pf_id end,
    'template_id', case when p_owner then c.template_id end,
    'sender_no', case when p_owner then c.sender_no end,
    'template_text', case when p_owner then c.template_text end,
    'variables', case when p_owner then c.variables end,
    'daily_limit', coalesce(c.daily_limit, 500),
    'used_today', app_private.notify_used_today(p_org, 'confirm'),
    'tests_today', app_private.notify_used_today(p_org, 'test'),
    'max_tests_per_day', app_private.notify_max_tests_per_day(),
    'tested_at', c.tested_at, 'test_ok', c.test_ok, 'test_error', c.test_error,
    'halted', c.halted_at is not null, 'halted_at', c.halted_at, 'halt_reason', c.halt_reason,
    'errors', coalesce(c.errors, 0), 'max_errors', app_private.notify_max_errors(),
    'errors_last_hour', (select count(*) from public.notify_calls x where x.org_id = p_org and not x.ok and x.at > now() - interval '1 hour'),
    'max_errors_per_hour', app_private.notify_max_errors_per_hour(),
    'unknown', (select count(*) from public.notify_messages m where m.org_id = p_org and m.status = 'unknown'),
    'updated_at', c.updated_at,
    'is_owner', p_owner)
  from (select 1) one left join public.notify_connections c on c.org_id = p_org
$$;

-- '보내는 중'으로 남은 행 정리: 그 발송의 자리표가 더 이상 살아 있지 않으면(함수가 중간에 끊겼다) '보냈는지 알 수 없음'으로 바꾼다.
-- 다시 보내지 않는다 — 사람이 확인한다. 끝난 자리표도 여기서 비운다.
create function app_private.notify_sweep(p_org uuid) returns void
language plpgsql set search_path = '' as $$
begin
  update public.notify_messages m
     set status = 'unknown', error = 'interrupted', finished_at = now()
   where m.org_id = p_org and m.status = 'sending'
     and not exists (select 1 from public.notify_connections c
                      where c.org_id = p_org and c.lease_batch = m.batch_id and c.lease_until > now());
  update public.notify_connections
     set lease_id = null, lease_until = null, lease_batch = null
   where org_id = p_org and lease_until is not null and lease_until <= now();
end $$;

-- ------------------------------------------------------------ 서버 전용: 연결 저장 (대표만)
-- 서버 함수가 로그인 사용자를 검증하고, 키를 암호화해서 넘긴다. p_key_cipher · p_secret_cipher 가 null 이면 저장된 키를 그대로 둔다(둘은 같이 온다).
-- 키·채널·템플릿이 바뀌면 시험 발송 결과를 지우고 멈춤 상태를 푼다(사람이 설정을 고쳤다).
--  돌려주는 값: { ok: true, settings } | { ok: false, reason: 'no_org' | 'owner_only' | 'invalid_input' | 'key_required' }
create function public.notify_save_connection(
  p_user uuid, p_pf_id text, p_template_id text, p_sender_no text, p_template_text text, p_variables jsonb, p_daily_limit integer default 500,
  p_key_cipher text default null, p_key_tail text default null, p_secret_cipher text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid; v_role text;
  c public.notify_connections;
  v_pf text := btrim(coalesce(p_pf_id, ''));
  v_tpl text := btrim(coalesce(p_template_id, ''));
  v_sender text := coalesce(p_sender_no, '');
  v_text text := coalesce(p_template_text, '');
  v_vars jsonb := coalesce(p_variables, '{}'::jsonb);
  v_limit integer := coalesce(p_daily_limit, 500);
  v_changed boolean;
begin
  select org_id, role into v_org, v_role from public.members where user_id = p_user;
  if v_org is null then return jsonb_build_object('ok', false, 'reason', 'no_org'); end if;
  if v_role <> 'owner' then return jsonb_build_object('ok', false, 'reason', 'owner_only'); end if;
  if char_length(v_pf) not between 1 and 100 or v_pf ~ '[[:cntrl:][:space:]]'
     or char_length(v_tpl) not between 1 and 100 or v_tpl ~ '[[:cntrl:][:space:]]'
     or v_sender !~ '^[0-9]{0,15}$' or char_length(v_text) not between 1 and 1000
     or jsonb_typeof(v_vars) <> 'object' or v_limit not between 1 and 10000
     or ((p_key_cipher is null) <> (p_secret_cipher is null))
     or (p_key_cipher is not null and (char_length(p_key_cipher) not between 20 and 2000 or char_length(p_secret_cipher) not between 20 and 2000
                                       or char_length(coalesce(p_key_tail, '')) > 4)) then
    return jsonb_build_object('ok', false, 'reason', 'invalid_input');
  end if;

  select * into c from public.notify_connections where org_id = v_org for update;
  if not found then
    if p_key_cipher is null then return jsonb_build_object('ok', false, 'reason', 'key_required'); end if;
    -- 순번(seq)은 지금 시각에서 시작한다: 연결을 지웠다가 다시 만들어도 예전 순번과 겹치지 않게
    insert into public.notify_connections (org_id, key_tail, pf_id, template_id, sender_no, template_text, variables, daily_limit, updated_by, seq)
      values (v_org, coalesce(p_key_tail, ''), v_pf, v_tpl, v_sender, v_text, v_vars, v_limit, p_user, floor(extract(epoch from clock_timestamp()) * 1000)::bigint);
    insert into public.notify_secrets (org_id, key_cipher, secret_cipher) values (v_org, p_key_cipher, p_secret_cipher);
  else
    v_changed := c.pf_id <> v_pf or c.template_id <> v_tpl or c.sender_no <> v_sender or c.template_text <> v_text or c.variables <> v_vars or p_key_cipher is not null;
    update public.notify_connections
       set pf_id = v_pf, template_id = v_tpl, sender_no = v_sender, template_text = v_text, variables = v_vars, daily_limit = v_limit,
           key_tail = case when p_key_cipher is not null then coalesce(p_key_tail, '') else key_tail end,
           tested_at = case when v_changed then null else tested_at end,
           test_ok = case when v_changed then null else test_ok end,
           test_error = case when v_changed then null else test_error end,
           errors = case when v_changed then 0 else errors end,
           halted_at = case when v_changed then null else halted_at end,
           halt_reason = case when v_changed then null else halt_reason end,
           seq = seq + 1,                       -- 템플릿이 바뀌면 그 전에 세운 계획(미리보기)은 쓰지 않는다
           updated_at = now(), updated_by = p_user
     where org_id = v_org;
    if p_key_cipher is not null then
      update public.notify_secrets set key_cipher = p_key_cipher, secret_cipher = p_secret_cipher, updated_at = now() where org_id = v_org;
    end if;
  end if;
  return jsonb_build_object('ok', true, 'settings', app_private.notify_settings_json(v_org, true));
end $$;

-- ------------------------------------------------------------ 서버 전용: 일을 시작할 때 읽는 것
-- 로그인 사용자의 유통사·역할·연결(암호문 포함). p_with_data 이면 확인서를 만들 작업공간·오늘 작업과,
-- p_date 납품일에 이미 보낸(보내려던) 확인서도 같이 준다 — 거래처의 휴대폰 번호는 이 작업공간 안에 있다(브라우저가 보낸 번호를 쓰지 않는다).
create function public.notify_context(p_user uuid, p_with_data boolean default false, p_date date default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid; v_role text; v_name text;
  c public.notify_connections;
  s public.notify_secrets;
  v jsonb;
begin
  select m.org_id, m.role, coalesce(nullif(m.display_name, ''), nullif(split_part(m.email, '@', 1), ''), '담당자')
    into v_org, v_role, v_name from public.members m where m.user_id = p_user;
  if v_org is null then return jsonb_build_object('ok', false, 'reason', 'no_org'); end if;
  perform app_private.notify_sweep(v_org);
  select * into c from public.notify_connections where org_id = v_org;
  if found then select * into s from public.notify_secrets where org_id = v_org; end if;
  v := jsonb_build_object(
    'ok', true, 'org_id', v_org, 'role', v_role, 'name', v_name,
    'today', to_char(now() at time zone 'Asia/Seoul', 'YYYY-MM-DD'),
    'settings', app_private.notify_settings_json(v_org, v_role = 'owner'),
    'errors_last_hour', (select count(*) from public.notify_calls x where x.org_id = v_org and not x.ok and x.at > now() - interval '1 hour'),
    'max_errors_per_hour', app_private.notify_max_errors_per_hour(),
    'connection', case when c.org_id is null then null else jsonb_build_object(
        'pf_id', c.pf_id, 'template_id', c.template_id, 'sender_no', c.sender_no, 'template_text', c.template_text, 'variables', c.variables,
        'daily_limit', c.daily_limit, 'used_today', app_private.notify_used_today(v_org, 'confirm'),
        'tests_today', app_private.notify_used_today(v_org, 'test'), 'max_tests_per_day', app_private.notify_max_tests_per_day(),
        'errors', c.errors, 'halted', c.halted_at is not null, 'halt_reason', c.halt_reason,
        'seq', c.seq, 'busy', c.lease_until is not null and c.lease_until > now(),
        'key_cipher', s.key_cipher, 'secret_cipher', s.secret_cipher) end);
  if coalesce(p_with_data, false) then
    v := v || jsonb_build_object(
      'workspace', (select data from public.workspaces where org_id = v_org),
      'session', (select data from public.sessions where org_id = v_org),
      'priors', case when p_date is null then '[]'::jsonb else coalesce((
        select jsonb_agg(jsonb_build_object(
            'id', p.id, 'batch_id', p.batch_id, 'client', p.client_name, 'status', p.status, 'kind', p.kind, 'part_no', p.part_no, 'part_count', p.part_count,
            'basis', p.basis, 'fingerprint', p.fingerprint, 'error', p.error, 'at', p.created_at, 'by', p.sent_by_name) order by p.id)
          from public.notify_messages p
         where p.org_id = v_org and p.purpose = 'confirm' and p.delivery_date = p_date), '[]'::jsonb) end);
  end if;
  return v;
end $$;

-- ------------------------------------------------------------ 서버 전용: 발송 시작 · 한 건의 결과 · 끝
-- 발송 시작. 한 트랜잭션에서: 멈춤·다른 발송·순번·하루 상한·같은 확인서를 확인하고 → '보내는 중' 행을 적고 → 자리표를 잡는다.
--  p_seq      : 서버 함수가 계획을 세울 때 본 순번(notify_context 의 connection.seq). 그 사이 발송 기록이 바뀌었으면 자리를 주지 않는다(stale)
--               → 서버 함수는 다시 읽고 계획을 다시 세운다. 그래서 두 사람이 동시에 눌러도 같은 확인서가 두 번 나가지 않는다.
--  p_purpose  : 'confirm' | 'test'(대표만, 하루 횟수 제한, 한 건)
--  p_messages : [{ client, date, kind, part_no, part_count, fingerprint, basis, body, chars, phone_tail }]   이번에 보낼 알림톡들(한 건이 한 행)
--  돌려주는 값: { ok: true, batch_id, lease, ids: [행 번호 …], used, limit }
--             { ok: false, reason: 'no_org' | 'not_connected' | 'owner_only' | 'halted' | 'busy' | 'stale' | 'daily_limit' | 'test_limit' | 'duplicate' | 'invalid_input', used, limit }
create function public.notify_begin_send(p_user uuid, p_seq bigint, p_purpose text, p_messages jsonb, p_lease_seconds integer default 120) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid; v_role text; v_name text;
  c public.notify_connections;
  o jsonb;
  v_purpose text := coalesce(p_purpose, 'confirm');
  v_batch uuid := gen_random_uuid();
  v_lease uuid := gen_random_uuid();
  v_ids bigint[] := '{}';
  v_id bigint;
  v_n integer;
  v_used integer;
  v_kind text;
begin
  select m.org_id, m.role, coalesce(nullif(m.display_name, ''), nullif(split_part(m.email, '@', 1), ''), '담당자')
    into v_org, v_role, v_name from public.members m where m.user_id = p_user;
  if v_org is null then return jsonb_build_object('ok', false, 'reason', 'no_org'); end if;
  if v_purpose not in ('confirm', 'test') then return jsonb_build_object('ok', false, 'reason', 'invalid_input'); end if;
  if v_purpose = 'test' and v_role <> 'owner' then return jsonb_build_object('ok', false, 'reason', 'owner_only'); end if;
  select * into c from public.notify_connections where org_id = v_org for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'not_connected'); end if;
  perform app_private.notify_sweep(v_org);
  select * into c from public.notify_connections where org_id = v_org;
  if c.halted_at is not null then return jsonb_build_object('ok', false, 'reason', 'halted'); end if;
  if c.lease_until is not null and c.lease_until > now() then return jsonb_build_object('ok', false, 'reason', 'busy'); end if;
  if c.seq is distinct from p_seq then return jsonb_build_object('ok', false, 'reason', 'stale'); end if;
  if p_messages is null or jsonb_typeof(p_messages) <> 'array' or jsonb_array_length(p_messages) not between 1 and 50 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_input');
  end if;
  v_n := jsonb_array_length(p_messages);
  for o in select * from jsonb_array_elements(p_messages) loop
    v_kind := coalesce(o ->> 'kind', 'full');
    if (o ->> 'fingerprint') is null or (o ->> 'fingerprint') !~ '^[0-9a-f]{64}$'
       or char_length(coalesce(o ->> 'body', '')) not between 1 and 1100
       or coalesce(o ->> 'phone_tail', '') !~ '^[0-9]{4}$'
       or coalesce(o ->> 'part_no', '1') !~ '^([1-9]|1[0-9]|20)$' or coalesce(o ->> 'part_count', '1') !~ '^([1-9]|1[0-9]|20)$'
       or (o ? 'basis' and jsonb_typeof(o -> 'basis') <> 'object')
       or (v_purpose = 'test' and (v_kind <> 'test' or v_n <> 1))
       or (v_purpose = 'confirm' and (v_kind not in ('full', 'added', 'forced')
            or (o ->> 'date') is null or (o ->> 'date') !~ '^\d{4}-\d{2}-\d{2}$'
            or char_length(coalesce(o ->> 'client', '')) not between 1 and 60)) then
      return jsonb_build_object('ok', false, 'reason', 'invalid_input');
    end if;
  end loop;

  -- 하루 상한: 넘으면 한 건도 보내지 않는다
  v_used := app_private.notify_used_today(v_org, v_purpose);
  if v_purpose = 'test' and v_used >= app_private.notify_max_tests_per_day() then
    return jsonb_build_object('ok', false, 'reason', 'test_limit', 'used', v_used, 'limit', app_private.notify_max_tests_per_day());
  end if;
  if v_purpose = 'confirm' and v_used + v_n > c.daily_limit then
    return jsonb_build_object('ok', false, 'reason', 'daily_limit', 'used', v_used, 'limit', c.daily_limit);
  end if;

  -- 같은 확인서(같은 지문)가 이미 나갔거나 나갔을 수 있으면 받지 않는다. "다시 보내기"(forced)만 예외
  if v_purpose = 'confirm' and exists (
      select 1 from jsonb_array_elements(p_messages) x
        join public.notify_messages m on m.org_id = v_org and m.fingerprint = x ->> 'fingerprint'
       where coalesce(x ->> 'kind', 'full') <> 'forced' and m.purpose = 'confirm' and m.status in ('sending', 'accepted', 'unknown')) then
    return jsonb_build_object('ok', false, 'reason', 'duplicate');
  end if;
  if v_purpose = 'confirm' and (select count(*) from (select distinct x ->> 'fingerprint' from jsonb_array_elements(p_messages) x where coalesce(x ->> 'kind', 'full') <> 'forced') d)
       <> (select count(*) from jsonb_array_elements(p_messages) x where coalesce(x ->> 'kind', 'full') <> 'forced') then
    return jsonb_build_object('ok', false, 'reason', 'duplicate');
  end if;

  -- 보관 기간이 지난 발송 기록은 그 유통사가 새로 보낼 때 같이 지운다(오래 보내지 않는 유통사는 notify_purge_old 가 지운다)
  delete from public.notify_messages where org_id = v_org and created_at < now() - app_private.notify_retention();
  delete from public.notify_calls where org_id = v_org and at < now() - app_private.notify_retention();

  -- 검증을 모두 통과한 뒤에만 행을 넣는다
  for o in select * from jsonb_array_elements(p_messages) loop
    insert into public.notify_messages (org_id, batch_id, purpose, delivery_date, client_name, phone_tail, kind, part_no, part_count, fingerprint, basis, body, chars, status, sent_by, sent_by_name)
      values (v_org, v_batch, v_purpose, case when v_purpose = 'confirm' then (o ->> 'date')::date end,
              case when v_purpose = 'confirm' then o ->> 'client' else '' end, o ->> 'phone_tail',
              case when v_purpose = 'test' then 'test' else coalesce(o ->> 'kind', 'full') end,
              coalesce((o ->> 'part_no')::integer, 1), coalesce((o ->> 'part_count')::integer, 1), o ->> 'fingerprint',
              coalesce(o -> 'basis', '{}'::jsonb), o ->> 'body', char_length(o ->> 'body'), 'sending', p_user, v_name)
      returning id into v_id;
    v_ids := v_ids || v_id;
  end loop;
  update public.notify_connections
     set seq = seq + 1, lease_id = v_lease, lease_batch = v_batch,
         lease_until = now() + make_interval(secs => least(greatest(coalesce(p_lease_seconds, 120), 10), 600))
   where org_id = v_org;
  return jsonb_build_object('ok', true, 'org_id', v_org, 'batch_id', v_batch, 'lease', v_lease, 'ids', to_jsonb(v_ids),
    'used', v_used + case when v_purpose = 'confirm' then v_n else 1 end,
    'limit', case when v_purpose = 'confirm' then c.daily_limit else app_private.notify_max_tests_per_day() end);
end $$;

-- 알림톡 한 건을 보낸 직후 부른다: 그 행의 결과를 적고, 호출 기록을 남기고, 이어진 오류를 세고(정해 둔 횟수만큼 이어지면 멈춘다), 자리표를 늘린다.
-- 한 건씩 바로 적는다 — 함수가 중간에 끊겨도 이미 결과를 받은 것은 '알 수 없음'이 되지 않는다.
--  p_result: { id, status: 'accepted' | 'failed' | 'unknown', error, detail, http, ms }
-- 아직 '보내는 중'인 행만 고친다. 자리표가 끝나 '알 수 없음(interrupted)'으로 정리된 행도, 사람이 아직 확인하지 않았으면 확실한 결과로 고친다.
--  돌려주는 값: { ok, applied, errors, halted }
create function public.notify_note_result(p_org uuid, p_batch uuid, p_lease uuid, p_result jsonb, p_user uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r jsonb := p_result;
  c public.notify_connections;
  m public.notify_messages;
  v_status text := r ->> 'status';
  v_ok boolean;
  v_err text := nullif(left(coalesce(r ->> 'error', ''), 40), '');
  v_http integer := case when (r ->> 'http') ~ '^\d{1,3}$' then (r ->> 'http')::integer end;
  v_ms integer := case when (r ->> 'ms') ~ '^\d{1,9}$' then (r ->> 'ms')::integer end;
  v_applied integer := 0;
begin
  if r is null or jsonb_typeof(r) <> 'object' or v_status is null or v_status not in ('accepted', 'failed', 'unknown')
     or (r ->> 'id') is null or (r ->> 'id') !~ '^\d{1,18}$' then
    return jsonb_build_object('ok', false, 'reason', 'invalid_input');
  end if;
  v_ok := v_status = 'accepted';
  select * into c from public.notify_connections where org_id = p_org for update;
  update public.notify_messages
     set status = v_status, error = v_err, detail = nullif(left(coalesce(r ->> 'detail', ''), 300), ''), http_status = v_http, finished_at = now()
   where id = (r ->> 'id')::bigint and org_id = p_org and batch_id = p_batch
     and (status = 'sending' or (status = 'unknown' and error = 'interrupted' and resolved_at is null))
   returning * into m;
  get diagnostics v_applied = row_count;
  if v_applied = 0 then return jsonb_build_object('ok', true, 'applied', 0, 'errors', coalesce(c.errors, 0), 'halted', c.halted_at is not null); end if;
  insert into public.notify_calls (org_id, kind, ok, error, http_status, duration_ms, batch_id, message_id, user_id)
    values (p_org, m.purpose, v_ok, v_err, v_http, v_ms, p_batch, m.id, p_user);
  if c.org_id is null then return jsonb_build_object('ok', true, 'applied', 1, 'errors', 0, 'halted', false); end if;     -- 보내는 사이 연결을 지웠다
  update public.notify_connections
     set errors = case when v_ok then 0 else errors + 1 end,
         halted_at = case when not v_ok and errors + 1 >= app_private.notify_max_errors() and halted_at is null then now() else halted_at end,
         halt_reason = case when not v_ok and errors + 1 >= app_private.notify_max_errors() and halted_at is null then coalesce(v_err, 'error') else halt_reason end,
         tested_at = case when m.purpose = 'test' then now() else tested_at end,
         test_ok = case when m.purpose = 'test' then v_ok else test_ok end,
         test_error = case when m.purpose = 'test' then (case when v_ok then null else coalesce(v_err, 'error') end) else test_error end,
         lease_until = case when lease_id = p_lease and lease_until > now() then now() + interval '120 seconds' else lease_until end,
         updated_at = now()
   where org_id = p_org
   returning * into c;
  return jsonb_build_object('ok', true, 'applied', 1, 'errors', c.errors, 'halted', c.halted_at is not null);
end $$;

-- 발송 끝: 부르지 않고 건너뛴 행(앞의 오류로 멈췄다)을 '실패(부르지 않음)'로 적고 자리표를 내놓는다.
--  p_skipped: [행 번호 …] — 솔라피를 부르지 않은 것이 **확실한** 행만 넘긴다
create function public.notify_finish_send(p_org uuid, p_batch uuid, p_lease uuid, p_skipped jsonb default '[]'::jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_n integer := 0;
begin
  if p_skipped is not null and jsonb_typeof(p_skipped) <> 'array' then return jsonb_build_object('ok', false, 'reason', 'invalid_input'); end if;
  perform 1 from public.notify_connections where org_id = p_org for update;
  update public.notify_messages
     set status = 'failed', error = 'not_attempted', finished_at = now()
   where org_id = p_org and batch_id = p_batch and status = 'sending'
     and id in (select x::bigint from jsonb_array_elements_text(coalesce(p_skipped, '[]'::jsonb)) x where x ~ '^\d{1,18}$');
  get diagnostics v_n = row_count;
  update public.notify_connections
     set seq = seq + 1,
         lease_id = case when lease_id = p_lease then null else lease_id end,
         lease_until = case when lease_id = p_lease then null else lease_until end,
         lease_batch = case when lease_id = p_lease then null else lease_batch end
   where org_id = p_org;
  perform app_private.notify_sweep(p_org);
  return jsonb_build_object('ok', true, 'skipped', v_n);
end $$;

-- 보관 기간(90일)이 지난 발송 기록을 모든 유통사에서 지운다. 서버 전용(예약 작업이나 대시보드 SQL 편집기에서 실행).
create function public.notify_purge_old() returns integer
language plpgsql security definer set search_path = '' as $$
declare v_n integer;
begin
  delete from public.notify_messages where created_at < now() - app_private.notify_retention();
  get diagnostics v_n = row_count;
  delete from public.notify_calls where at < now() - app_private.notify_retention();
  return v_n;
end $$;

revoke all on function
  public.notify_save_connection(uuid, text, text, text, text, jsonb, integer, text, text, text), public.notify_context(uuid, boolean, date),
  public.notify_begin_send(uuid, bigint, text, jsonb, integer), public.notify_note_result(uuid, uuid, uuid, jsonb, uuid),
  public.notify_finish_send(uuid, uuid, uuid, jsonb), public.notify_purge_old()
  from public, anon, authenticated;
grant execute on function
  public.notify_save_connection(uuid, text, text, text, text, jsonb, integer, text, text, text), public.notify_context(uuid, boolean, date),
  public.notify_begin_send(uuid, bigint, text, jsonb, integer), public.notify_note_result(uuid, uuid, uuid, jsonb, uuid),
  public.notify_finish_send(uuid, uuid, uuid, jsonb), public.notify_purge_old()
  to service_role;

-- ------------------------------------------------------------ RPC: 화면이 부르는 것
-- 연결 상태. 키는 돌려주지 않는다(대표에게도 끝 4자만).
create function public.notify_settings() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org();
begin
  return app_private.notify_settings_json(v_org, app_private.is_owner());
end $$;

-- 연결 지우기(대표만). 저장된 키도 함께 지워진다(on delete cascade). 발송 기록은 남는다(유통사를 지우거나 보관 기간이 지나면 지워진다).
create function public.notify_disconnect() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_owner();
begin
  delete from public.notify_connections where org_id = v_org;
  perform app_private.notify_sweep(v_org);     -- 보내는 중이던 것이 있었다면 '알 수 없음'으로 남긴다
  return app_private.notify_settings_json(v_org, true);
end $$;

-- 오류가 이어져 멈춘 것을 사람이 확인하고 다시 켠다.
create function public.notify_resume() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org();
begin
  update public.notify_connections
     set errors = 0, halted_at = null, halt_reason = null, updated_at = now(), updated_by = (select auth.uid())
   where org_id = v_org;
  return app_private.notify_settings_json(v_org, app_private.is_owner());
end $$;

-- '보냈는지 알 수 없음'을 사람이 확인한 뒤(솔라피 화면이나 식당에 물어서) 적는다.
--   p_went = true  : 나갔다 → 접수된 것으로 둔다(다시 보내지 않는다)
--   p_went = false : 나가지 않았다 → 없던 일로 한다(void). 다음에 보낼 때 다시 나간다
create function public.notify_resolve_unknown(p_id bigint, p_went boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org();
begin
  if p_went is null then raise exception 'invalid_input' using errcode = '22023'; end if;
  update public.notify_messages
     set status = case when p_went then 'accepted' else 'void' end,
         resolved_by = (select auth.uid()), resolved_by_name = app_private.my_name(), resolved_at = now()
   where id = p_id and org_id = v_org and status = 'unknown';
  if not found then raise exception 'message_not_found' using errcode = 'P0001'; end if;
  update public.notify_connections set seq = seq + 1 where org_id = v_org;
  return jsonb_build_object('ok', true);
end $$;

-- 발송 이력: 발송("보내기" 한 번)마다 한 줄, 최근 것부터. 그 안의 알림톡별 결과와 보낸 글도 같이 준다.
create function public.notify_history(p_limit integer default 30) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org(); v_limit integer := least(greatest(coalesce(p_limit, 30), 1), 200);
begin
  perform app_private.notify_sweep(v_org);
  return coalesce((
    select jsonb_agg(b.j order by b.at desc, b.first_id desc) from (
      select min(s.created_at) as at, min(s.id) as first_id, jsonb_build_object(
          'batch_id', s.batch_id, 'at', min(s.created_at), 'by', min(s.sent_by_name), 'purpose', min(s.purpose),
          'accepted', count(*) filter (where s.status = 'accepted'), 'failed', count(*) filter (where s.status = 'failed'),
          'unknown', count(*) filter (where s.status = 'unknown'), 'sending', count(*) filter (where s.status = 'sending'),
          'void', count(*) filter (where s.status = 'void'),
          'messages', jsonb_agg(jsonb_build_object(
              'id', s.id, 'date', s.delivery_date, 'client', s.client_name, 'phone_tail', s.phone_tail, 'kind', s.kind,
              'part_no', s.part_no, 'part_count', s.part_count, 'chars', s.chars, 'body', s.body,
              'status', s.status, 'error', s.error, 'detail', s.detail,
              'resolved_by', s.resolved_by_name, 'resolved_at', s.resolved_at) order by s.id)) as j
        from public.notify_messages s
       where s.org_id = v_org
       group by s.batch_id
       order by min(s.created_at) desc, min(s.id) desc
       limit v_limit) b), '[]'::jsonb);
end $$;

-- ------------------------------------------------------------ 실행 권한
revoke all on all functions in schema app_private from public;
grant execute on all functions in schema app_private to authenticated, service_role;

revoke all on function public.notify_settings(), public.notify_disconnect(), public.notify_resume(),
  public.notify_resolve_unknown(bigint, boolean), public.notify_history(integer)
  from public, anon;
grant execute on function public.notify_settings(), public.notify_disconnect(), public.notify_resume(),
  public.notify_resolve_unknown(bigint, boolean), public.notify_history(integer)
  to authenticated;
