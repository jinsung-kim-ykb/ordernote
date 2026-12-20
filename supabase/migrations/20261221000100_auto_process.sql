-- 오더노트 3단계: 서버 자동 처리
--
--  * auto_orders: 서버가 받은 메시지를 묶어서 처리한 주문 한 건이 한 행. 결과(result)는 화면의 session.extracted 값과 같은 모양이다.
--  * auto_state:  유통사당 한 행. 지금 처리 중인 실행의 자리표(lease)와 "처리 중에 새 글이 왔다" 표시.
--  * ai_calls:    열 추가(자동 처리인지, 한 번 호출/도구 방식, 도구 호출 수, 걸린 시간, 캐시 토큰). 주문 원문은 기록하지 않는다.
--
-- 원칙 (1·2단계와 같다)
--  * 모든 테이블에 RLS 를 켠다. 브라우저(authenticated)는 자기 유통사 행을 읽기만 하고, 쓰기는 전부 아래 함수(RPC)로만 한다.
--  * 서버는 오늘 작업(sessions)·작업공간(workspaces)을 읽기만 한다. 여기 있는 어떤 함수도 그 두 표를 고치지 않는다.
--    결과는 담당자가 "받은 주문 가져오기"를 누를 때 화면이 읽어 가서 오늘 작업에 넣는다(설계: docs/STAGE3_DESIGN.md).
--  * 같은 주문을 두 번 처리해도 결과는 한 번만 반영된다: 유통사 단위 자리표 + (org_id, order_key) 유일 키 + 조건부 저장.
--  * 하루 확정은 사람이 한다. 서버가 확정하는 함수는 없다.
--  * 기존 표의 데이터를 지우거나 바꾸지 않는다(ai_calls 에는 열만 더한다).

-- ------------------------------------------------------------ 테이블
create table public.auto_state (
  org_id uuid primary key references public.orgs (id) on delete cascade,
  lease_id uuid,                   -- 지금 처리 중인 실행. null = 아무도 처리하고 있지 않음
  lease_until timestamptz,         -- 이 시각이 지나면 그 실행은 죽은 것으로 보고 다른 실행이 넘겨받는다
  dirty boolean not null default false,   -- 처리 중에 새 글이 왔다(또는 다시 처리 요청) → 돌고 있는 실행이 끝낼 때 한 번 더 돈다
  last_run_at timestamptz,
  ai_limit integer,                -- 서버가 쓰는 하루 AI 호출 상한(화면 표시용. 실제 상한은 서버 함수의 환경변수)
  updated_at timestamptz not null default now()
);

create table public.auto_orders (
  id bigint generated always as identity primary key,
  org_id uuid not null references public.orgs (id) on delete cascade,
  order_key text not null check (char_length(order_key) between 1 and 200),   -- '거래처|YYYY-MM-DD HH:MM[|n]' (core.js 의 주문 키). 주문이 아닌 글은 '!msg:<번호>'
  client_name text not null default '' check (char_length(client_name) <= 60),
  at_text text not null default '' check (at_text = '' or at_text ~ '^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$'),   -- 첫 메시지를 받은 시각(한국 시간)
  base_date date,                  -- 처리할 때 쓴 기본 납품일
  body_hash text not null default '' check (char_length(body_hash) <= 20),   -- core.js hashText(본문): 화면이 캐시 키를 만들 때 쓴다
  input_hash text not null check (input_hash ~ '^[0-9a-f]{64}$'),             -- 결과를 정하는 입력 전체의 sha256. 같으면 다시 처리하지 않는다
  message_ids bigint[] not null default '{}',
  status text not null default 'retry' check (status in ('retry', 'done', 'failed', 'skipped', 'ignored')),
  attempts integer not null default 0,
  error text,                      -- 마지막 처리 오류의 이름(내용 없음)
  engine text check (engine is null or engine in ('rule', 'ai', 'ai_tools')),
  cacheable boolean not null default false,   -- 화면의 AI 캐시(session.extracted)에 넣어도 되는 결과인가
  ai_error text,                   -- AI 를 불렀지만 실패해서 규칙 엔진 결과로 대신한 이유(timeout · daily_limit · tool_limit …)
  result jsonb check (result is null or jsonb_typeof(result) = 'object'),      -- { lines: [...] } — validateExtracted 를 거친 것
  lines integer not null default 0,
  pending_lines integer not null default 0,
  auto_lines integer not null default 0,
  processed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, order_key)
);
create index auto_orders_org_status_idx on public.auto_orders (org_id, status);
create index auto_orders_messages_idx on public.auto_orders using gin (message_ids);

alter table public.ai_calls
  add column source text not null default 'extract' check (source in ('extract', 'auto')),   -- extract = 화면이 부른 것, auto = 서버 자동 처리
  add column mode text check (mode is null or mode in ('single', 'tools', 'guard')),          -- single = 한 번 호출, tools = 도구 방식, guard = 모델을 부르지 않고 끝냄
  add column tool_calls integer,
  add column tools jsonb,          -- 도구 이름 → 호출 횟수
  add column turns integer,        -- 모델 왕복 수
  add column duration_ms integer,
  add column cache_read_tokens integer,
  add column cache_write_tokens integer;

-- ------------------------------------------------------------ RLS
alter table public.auto_state enable row level security;
alter table public.auto_orders enable row level security;

-- 읽기만 허용한다. insert/update/delete 정책이 없으므로 직접 쓰기는 전부 거부된다.
create policy auto_state_select_own on public.auto_state for select to authenticated
  using (org_id = (select app_private.current_org()));
create policy auto_orders_select_own on public.auto_orders for select to authenticated
  using (org_id = (select app_private.current_org()));

revoke all on public.auto_state, public.auto_orders from anon, authenticated;
grant select on public.auto_state, public.auto_orders to authenticated;
grant all on public.auto_state, public.auto_orders to service_role;

-- 받은 메시지가 지워지면(보관 기간 · 발신자 삭제) 그 메시지가 든 처리 결과도 같이 지운다. 결과에는 그 글에서 나온 표현이 들어 있다.
create function app_private.auto_forget_message() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.auto_orders where org_id = old.org_id and message_ids @> array[old.id];
  return old;
end $$;
create trigger kakao_messages_auto_forget after delete on public.kakao_messages
  for each row execute function app_private.auto_forget_message();

-- ------------------------------------------------------------ 도우미
create function app_private.auto_max_attempts() returns integer
language sql immutable set search_path = '' as $$ select 3 $$;

-- 한 번에 읽는 받은 글의 수(오래된 것부터). 이보다 많이 쌓이면 가져간 뒤에 나머지가 처리된다.
create function app_private.auto_message_limit() returns integer
language sql immutable set search_path = '' as $$ select 2000 $$;

-- 처리에 쓸 자료: 작업공간·오늘 작업(읽기만), 아직 가져가지 않은 받은 글, 그 발신자들.
-- 주의: security definer 가 아니다. 서버 전용 함수(auto_begin · auto_context) 안에서만 쓴다.
create function app_private.auto_context_json(p_org uuid) returns jsonb
language sql stable set search_path = '' as $$
  with msgs as (
    select m.id, m.sender_id, m.received_at, m.body, m.kind
      from public.kakao_messages m join public.kakao_senders s on s.id = m.sender_id
     where m.org_id = p_org and m.taken_at is null and not s.blocked
     order by m.received_at, m.id
     limit app_private.auto_message_limit())
  select jsonb_build_object(
    'workspace', (select data from public.workspaces where org_id = p_org),
    'session', (select data from public.sessions where org_id = p_org),
    'today', to_char(now() at time zone 'Asia/Seoul', 'YYYY-MM-DD'),
    'max_attempts', app_private.auto_max_attempts(),
    'messages', coalesce((select jsonb_agg(jsonb_build_object(
        'id', id, 'sender_id', sender_id,
        'at', to_char(received_at at time zone 'Asia/Seoul', 'YYYY-MM-DD HH24:MI'),
        'body', body, 'kind', kind) order by received_at, id) from msgs), '[]'::jsonb),
    'senders', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'client_name', s.client_name) order by s.id)
        from public.kakao_senders s where s.id in (select sender_id from msgs)), '[]'::jsonb))
$$;

-- 자리표가 아직 내 것인지 확인하고 연장한다. 내 것이 아니면 false.
create function app_private.auto_hold(p_org uuid, p_lease uuid, p_seconds integer default 120) returns boolean
language plpgsql set search_path = '' as $$
begin
  update public.auto_state
     set lease_until = now() + make_interval(secs => least(greatest(coalesce(p_seconds, 120), 10), 600)), updated_at = now()
   where org_id = p_org and lease_id = p_lease and lease_until > now();
  return found;
end $$;

-- ------------------------------------------------------------ 서버 전용: 실행 시작 · 자료 다시 읽기 · 끝
-- 유통사는 서버가 정한다: 수신 토큰의 해시(카카오 수신 직후) 또는 로그인한 사용자의 ID(화면이 깨운 경우). 인자로 유통사 번호를 받지 않는다.
--  돌려주는 값
--    { ok: true, org_id, lease, workspace, session, today, max_attempts, messages: [...], senders: [...] }
--    { ok: false, reason: 'no_org' | 'busy' }      busy = 다른 실행이 돌고 있다(그 실행이 끝낼 때 한 번 더 돌도록 dirty 를 켠다)
create function public.auto_begin(p_token_hash text default null, p_user uuid default null, p_lease_seconds integer default 120) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid;
  st public.auto_state;
  v_lease uuid := gen_random_uuid();
begin
  if p_token_hash is not null then
    select org_id into v_org from public.kakao_channels where token_hash = p_token_hash;
  elsif p_user is not null then
    select org_id into v_org from public.members where user_id = p_user;
  end if;
  if v_org is null then return jsonb_build_object('ok', false, 'reason', 'no_org'); end if;

  insert into public.auto_state (org_id) values (v_org) on conflict (org_id) do nothing;
  select * into st from public.auto_state where org_id = v_org for update;
  if st.lease_id is not null and st.lease_until > now() then
    update public.auto_state set dirty = true, updated_at = now() where org_id = v_org;
    return jsonb_build_object('ok', false, 'reason', 'busy');
  end if;
  update public.auto_state
     set lease_id = v_lease, lease_until = now() + make_interval(secs => least(greatest(coalesce(p_lease_seconds, 120), 10), 600)),
         dirty = false, last_run_at = now(), updated_at = now()
   where org_id = v_org;
  return jsonb_build_object('ok', true, 'org_id', v_org, 'lease', v_lease) || app_private.auto_context_json(v_org);
end $$;

-- 같은 실행이 한 번 더 돌 때 자료를 다시 읽는다.
create function public.auto_context(p_org uuid, p_lease uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not app_private.auto_hold(p_org, p_lease) then return jsonb_build_object('ok', false, 'reason', 'lost_lease'); end if;
  return jsonb_build_object('ok', true, 'org_id', p_org, 'lease', p_lease) || app_private.auto_context_json(p_org);
end $$;

-- 실행을 끝낸다. 처리하는 동안 새 글이 왔고(dirty) p_continue 이면 자리를 그대로 쥐고 again = true 를 돌려준다(한 번 더 돈다).
create function public.auto_finish(p_org uuid, p_lease uuid, p_continue boolean default true) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare st public.auto_state;
begin
  select * into st from public.auto_state where org_id = p_org for update;
  if not found or st.lease_id is distinct from p_lease then return jsonb_build_object('ok', false, 'reason', 'lost_lease', 'again', false); end if;
  if st.dirty and coalesce(p_continue, true) then
    update public.auto_state set dirty = false, lease_until = now() + interval '120 seconds', updated_at = now() where org_id = p_org;
    return jsonb_build_object('ok', true, 'again', true);
  end if;
  update public.auto_state set lease_id = null, lease_until = null, updated_at = now() where org_id = p_org;
  return jsonb_build_object('ok', true, 'again', false);
end $$;

-- ------------------------------------------------------------ 서버 전용: 처리할 주문 정하기
-- p_orders: [{ order_key, input_hash, client_name, at_text, base_date, body_hash, message_ids: [..], ignored?: true }]
--   서버 함수가 화면과 같은 코드로 묶은 "아직 가져가지 않은 글이 든 주문" 전부. ignored = 주문이 아닌 글(이모티콘 등).
-- 하는 일
--   1. 더 이상 맞지 않는 행을 지운다: 아직 가져가지 않은 글이 들어 있는데 이번 목록에 없는 주문(묶음이 바뀌었다).
--   2. 주문마다: 같은 입력(input_hash)으로 이미 끝난 행(done · skipped · failed · ignored)은 건너뛴다 → 두 번 처리하지 않는다.
--      새 주문이거나 입력이 달라졌으면 시도 횟수를 0부터 다시 센다. 처리하려고 고를 때마다 +1. 이미 3번 시도했으면 failed 로 두고 건너뛴다.
--   3. 한 번에 처리할 주문은 p_limit 건까지만 고른다(오래된 것부터). 나머지는 시도 횟수를 세지 않고 남겨 둔다(deferred) → 같은 실행이 이어서 한다.
-- 돌려주는 값: { ok: true, todo: [order_key, ...], deferred: 남겨 둔 주문 수 }  |  { ok: false, reason: 'lost_lease' | 'invalid_input' }
create function public.auto_plan(p_org uuid, p_lease uuid, p_orders jsonb, p_limit integer default 20) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  o jsonb;
  r public.auto_orders;
  v_key text; v_hash text; v_ids bigint[];
  v_ignored boolean;
  v_keys text[] := '{}';
  v_todo text[] := '{}';
  v_deferred integer := 0;
  v_limit integer := least(greatest(coalesce(p_limit, 20), 1), 200);
  v_max integer := app_private.auto_max_attempts();
begin
  if not app_private.auto_hold(p_org, p_lease) then return jsonb_build_object('ok', false, 'reason', 'lost_lease'); end if;
  if p_orders is null or jsonb_typeof(p_orders) <> 'array' or jsonb_array_length(p_orders) > 5000 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_input');
  end if;
  select coalesce(array_agg(x ->> 'order_key'), '{}') into v_keys from jsonb_array_elements(p_orders) x;

  delete from public.auto_orders a
   where a.org_id = p_org and a.order_key <> all (v_keys)
     and exists (select 1 from public.kakao_messages m where m.org_id = p_org and m.taken_at is null and m.id = any (a.message_ids));

  for o in select * from jsonb_array_elements(p_orders) loop
    v_key := o ->> 'order_key';
    v_hash := o ->> 'input_hash';
    if v_key is null or char_length(v_key) not between 1 and 200 or v_hash is null or v_hash !~ '^[0-9a-f]{64}$' then
      return jsonb_build_object('ok', false, 'reason', 'invalid_input');
    end if;
    select coalesce(array_agg(x::bigint), '{}') into v_ids from jsonb_array_elements_text(coalesce(o -> 'message_ids', '[]'::jsonb)) x;

    v_ignored := coalesce((o ->> 'ignored')::boolean, false);
    select * into r from public.auto_orders where org_id = p_org and order_key = v_key for update;
    if not found or r.input_hash <> v_hash then
      -- 새 주문이거나 입력이 달라졌다(글이 더 왔다 · 거래처/납품일/읽는 방법이 바뀌었다): 처음부터 다시(시도 횟수 0)
      insert into public.auto_orders (org_id, order_key, client_name, at_text, base_date, body_hash, input_hash, message_ids, status, attempts)
        values (p_org, v_key, left(coalesce(o ->> 'client_name', ''), 60), coalesce(o ->> 'at_text', ''), nullif(o ->> 'base_date', '')::date,
                left(coalesce(o ->> 'body_hash', ''), 20), v_hash, v_ids, case when v_ignored then 'ignored' else 'retry' end, 0)
      on conflict (org_id, order_key) do update
        set client_name = excluded.client_name, at_text = excluded.at_text, base_date = excluded.base_date, body_hash = excluded.body_hash,
            input_hash = excluded.input_hash, message_ids = excluded.message_ids, status = excluded.status, attempts = 0,
            error = null, engine = null, cacheable = false, ai_error = null, result = null,
            lines = 0, pending_lines = 0, auto_lines = 0, processed_at = null, updated_at = now()
      returning * into r;
    elsif r.status <> 'retry' then
      -- done · skipped · failed · ignored 이고 입력이 같다: 다시 처리하지 않는다
      if r.message_ids is distinct from v_ids then update public.auto_orders set message_ids = v_ids where id = r.id; end if;
      continue;
    end if;
    if r.status <> 'retry' then continue; end if;      -- 방금 넣은 '주문이 아닌 글'
    -- 처리할 주문(retry): 시도 횟수가 다 찼으면 처리 실패, 이번 몫이 남아 있으면 시도 횟수를 세고 고른다, 아니면 남겨 둔다
    if r.attempts >= v_max then
      update public.auto_orders set status = 'failed', error = coalesce(error, 'gave_up'), updated_at = now() where id = r.id;
    elsif coalesce(array_length(v_todo, 1), 0) < v_limit then
      update public.auto_orders set attempts = attempts + 1, message_ids = v_ids, updated_at = now() where id = r.id;
      v_todo := v_todo || v_key;
    else
      v_deferred := v_deferred + 1;
    end if;
  end loop;
  return jsonb_build_object('ok', true, 'todo', to_jsonb(v_todo), 'deferred', v_deferred);
end $$;

-- 자리표 연장(한 주문을 읽을 때마다 부른다). 내 자리표가 아니면 false — 그 실행은 더 저장하지 못한다.
create function public.auto_hold(p_org uuid, p_lease uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  return app_private.auto_hold(p_org, p_lease);
end $$;

-- ------------------------------------------------------------ 서버 전용: 결과 저장
-- p_row: { order_key, input_hash, status: 'done' | 'error', engine, cacheable, ai_error, error, result: { lines: [...] }, lines, pending_lines, auto_lines }
-- 자리표가 유효하고, 그 행이 아직 retry 이고, 입력이 같을 때만 쓴다 → 늦게 도착한 중복 저장은 버린다(applied = false).
-- status = 'error' 는 처리 도중의 오류: 다음 실행이 다시 시도한다. 시도 횟수가 다 찼으면 failed.
create function public.auto_save_order(p_org uuid, p_lease uuid, p_row jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_key text := p_row ->> 'order_key';
  v_hash text := p_row ->> 'input_hash';
  v_status text := p_row ->> 'status';
  v_engine text := p_row ->> 'engine';
  v_result jsonb := p_row -> 'result';
  v_n integer;
begin
  if not app_private.auto_hold(p_org, p_lease) then return jsonb_build_object('ok', false, 'reason', 'lost_lease', 'applied', false); end if;
  if v_key is null or v_hash is null or v_status is null or v_status not in ('done', 'error') then
    return jsonb_build_object('ok', false, 'reason', 'invalid_input', 'applied', false);
  end if;
  if v_status = 'done' then
    if v_engine is null or v_engine not in ('rule', 'ai', 'ai_tools') or v_result is null or jsonb_typeof(v_result) <> 'object'
       or jsonb_typeof(v_result -> 'lines') is distinct from 'array' or octet_length(v_result::text) > 200000 then
      return jsonb_build_object('ok', false, 'reason', 'invalid_input', 'applied', false);
    end if;
    update public.auto_orders
       set status = 'done', engine = v_engine, cacheable = coalesce((p_row ->> 'cacheable')::boolean, false),
           ai_error = nullif(left(coalesce(p_row ->> 'ai_error', ''), 40), ''), error = null, result = v_result,
           lines = greatest(coalesce((p_row ->> 'lines')::integer, 0), 0),
           pending_lines = greatest(coalesce((p_row ->> 'pending_lines')::integer, 0), 0),
           auto_lines = greatest(coalesce((p_row ->> 'auto_lines')::integer, 0), 0),
           processed_at = now(), updated_at = now()
     where org_id = p_org and order_key = v_key and input_hash = v_hash and status = 'retry';
  else
    update public.auto_orders
       set status = case when attempts >= app_private.auto_max_attempts() then 'failed' else 'retry' end,
           error = nullif(left(coalesce(p_row ->> 'error', 'error'), 40), ''), updated_at = now()
     where org_id = p_org and order_key = v_key and input_hash = v_hash and status = 'retry';
  end if;
  get diagnostics v_n = row_count;
  return jsonb_build_object('ok', true, 'applied', v_n > 0);
end $$;

-- ------------------------------------------------------------ 서버 전용: AI 호출 기록(자동 처리용)
-- 1단계의 ai_begin_call 과 같은 방식으로 하루 상한을 센다(같은 표, 같은 잠금). 주문 1건 = 1행.
create function public.ai_begin_auto(p_org uuid, p_limit integer, p_model text default '') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_day date := (now() at time zone 'Asia/Seoul')::date;
  v_used integer;
  v_id bigint;
begin
  perform 1 from public.orgs where id = p_org for update;   -- 같은 유통사의 호출을 줄 세운다
  if not found then return jsonb_build_object('ok', false, 'reason', 'no_org'); end if;
  insert into public.auto_state (org_id, ai_limit) values (p_org, greatest(coalesce(p_limit, 0), 0))
    on conflict (org_id) do update set ai_limit = excluded.ai_limit;
  select count(*) into v_used from public.ai_calls where org_id = p_org and day = v_day;
  if v_used >= greatest(coalesce(p_limit, 0), 0) then
    return jsonb_build_object('ok', false, 'reason', 'daily_limit', 'used', v_used, 'limit', p_limit);
  end if;
  insert into public.ai_calls (org_id, user_id, day, model, source) values (p_org, null, v_day, left(coalesce(p_model, ''), 60), 'auto')
    returning id into v_id;
  return jsonb_build_object('ok', true, 'call_id', v_id, 'used', v_used + 1, 'limit', p_limit);
end $$;

-- 호출 결과 기록. p_meta: { mode, tool_calls, tools: { 도구 이름: 횟수 }, turns, duration_ms, cache_read_tokens, cache_write_tokens }
-- 화면이 부른 호출(extract)과 자동 처리 둘 다 쓴다. 주문 원문은 받지 않는다.
create function public.ai_finish_call2(p_id bigint, p_ok boolean, p_input_tokens integer default null, p_output_tokens integer default null,
                                       p_error text default null, p_meta jsonb default null) returns void
language plpgsql security definer set search_path = '' as $$
declare
  m jsonb := case when jsonb_typeof(p_meta) = 'object' then p_meta else '{}'::jsonb end;
  v_tools jsonb := null;
  num constant text := '^\d{1,9}$';
begin
  -- 도구 이름별 횟수는 우리가 정한 이름(영문 소문자·밑줄)과 숫자만 남긴다
  if jsonb_typeof(m -> 'tools') = 'object' then
    select jsonb_object_agg(k, v) into v_tools from jsonb_each(m -> 'tools') e(k, v)
     where k ~ '^[a-z_]{1,40}$' and jsonb_typeof(v) = 'number';
  end if;
  update public.ai_calls
     set ok = p_ok, input_tokens = p_input_tokens, output_tokens = p_output_tokens, error = left(p_error, 200),
         mode = case when m ->> 'mode' in ('single', 'tools', 'guard') then m ->> 'mode' else mode end,
         tool_calls = case when m ->> 'tool_calls' ~ num then (m ->> 'tool_calls')::integer else tool_calls end,
         tools = coalesce(v_tools, tools),
         turns = case when m ->> 'turns' ~ num then (m ->> 'turns')::integer else turns end,
         duration_ms = case when m ->> 'duration_ms' ~ num then (m ->> 'duration_ms')::integer else duration_ms end,
         cache_read_tokens = case when m ->> 'cache_read_tokens' ~ num then (m ->> 'cache_read_tokens')::integer else cache_read_tokens end,
         cache_write_tokens = case when m ->> 'cache_write_tokens' ~ num then (m ->> 'cache_write_tokens')::integer else cache_write_tokens end
   where id = p_id;
end $$;

revoke all on function
  public.auto_begin(text, uuid, integer), public.auto_context(uuid, uuid), public.auto_finish(uuid, uuid, boolean),
  public.auto_plan(uuid, uuid, jsonb, integer), public.auto_hold(uuid, uuid), public.auto_save_order(uuid, uuid, jsonb),
  public.ai_begin_auto(uuid, integer, text), public.ai_finish_call2(bigint, boolean, integer, integer, text, jsonb)
  from public, anon, authenticated;
grant execute on function
  public.auto_begin(text, uuid, integer), public.auto_context(uuid, uuid), public.auto_finish(uuid, uuid, boolean),
  public.auto_plan(uuid, uuid, jsonb, integer), public.auto_hold(uuid, uuid), public.auto_save_order(uuid, uuid, jsonb),
  public.ai_begin_auto(uuid, integer, text), public.ai_finish_call2(bigint, boolean, integer, integer, text, jsonb)
  to service_role;

-- ------------------------------------------------------------ RPC: 화면이 보는 것
-- 아직 가져가지 않은 받은 글에 대해 서버가 어디까지 처리했는지(건수만). 화면이 주기적으로 부른다.
--   done          처리된 주문 수            lines / pending_lines   그 주문들의 줄 수 / 확인 필요 줄 수(처리한 시점 기준)
--   ai            그중 AI 로 읽은 주문 수    ai_fallback             AI 가 실패해 기본 방식으로 대신한 주문 수
--   failed        처리 실패(3번 시도)        skipped                 담당자가 기본 방식으로 넘긴 주문 수
--   waiting       거래처는 지정됐는데 아직 처리되지 않은 받은 글 수(처리 중 포함)
--   unassigned    거래처를 지정하지 않아 기다리는 받은 글 수
--   running       지금 처리 중인 실행이 있는가
create function public.auto_status() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org(); v jsonb;
begin
  with open as (
    select m.id, s.client_name
      from public.kakao_messages m join public.kakao_senders s on s.id = m.sender_id
     where m.org_id = v_org and m.taken_at is null and not s.blocked),
  rows as (
    select a.* from public.auto_orders a
     where a.org_id = v_org and exists (select 1 from open o where o.id = any (a.message_ids)))
  select jsonb_build_object(
      'done', (select count(*) from rows where status = 'done'),
      'lines', (select coalesce(sum(lines), 0) from rows where status = 'done'),
      'pending_lines', (select coalesce(sum(pending_lines), 0) from rows where status = 'done'),
      'ai', (select count(*) from rows where status = 'done' and engine in ('ai', 'ai_tools')),
      'ai_fallback', (select count(*) from rows where status = 'done' and ai_error is not null),
      'failed', (select count(*) from rows where status = 'failed'),
      'skipped', (select count(*) from rows where status = 'skipped'),
      'waiting', (select count(*) from open o where o.client_name is not null
                    and not exists (select 1 from rows r where r.status <> 'retry' and o.id = any (r.message_ids))),
      'unassigned', (select count(*) from open o where o.client_name is null),
      'running', coalesce((select lease_id is not null and lease_until > now() from public.auto_state where org_id = v_org), false))
    into v;
  return v;
end $$;

-- 가져올 때 쓰는 처리 결과: 아직 가져가지 않은 받은 글이 든 주문 중 처리가 끝난 것.
create function public.auto_results(p_limit integer default 500) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org(); v_limit integer := least(greatest(coalesce(p_limit, 500), 1), 2000);
begin
  return coalesce((
    select jsonb_agg(row_json order by at_text, id) from (
      select a.id, a.at_text, jsonb_build_object(
          'order_key', a.order_key, 'client_name', a.client_name, 'at', a.at_text, 'base_date', a.base_date, 'body_hash', a.body_hash,
          'message_ids', a.message_ids, 'status', a.status, 'engine', a.engine, 'cacheable', a.cacheable, 'ai_error', a.ai_error,
          'result', a.result, 'lines', a.lines, 'pending_lines', a.pending_lines) as row_json
        from public.auto_orders a
       where a.org_id = v_org and a.status = 'done'
         and exists (select 1 from public.kakao_messages m join public.kakao_senders s on s.id = m.sender_id
                      where m.org_id = v_org and m.taken_at is null and not s.blocked and m.id = any (a.message_ids))
       order by a.at_text, a.id limit v_limit) x), '[]'::jsonb);
end $$;

-- "다시 처리": 처리 실패한 주문과 AI 대신 기본 방식으로 읽은 주문, 기본 방식으로 넘겼던 주문의 시도 횟수를 0으로 되돌린다.
-- 실제 처리는 화면이 이어서 부르는 서버 함수(auto-process)가 한다. 돌려주는 값: 되돌린 주문 수.
create function public.auto_retry() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org(); v_n integer;
begin
  update public.auto_orders a
     set status = 'retry', attempts = 0, error = null, ai_error = null, updated_at = now()
   where a.org_id = v_org and (a.status in ('failed', 'skipped') or (a.status = 'done' and a.ai_error is not null))
     and exists (select 1 from public.kakao_messages m where m.org_id = v_org and m.taken_at is null and m.id = any (a.message_ids));
  get diagnostics v_n = row_count;
  return jsonb_build_object('reset', v_n);
end $$;

-- "기본 방식으로 넘기기": 처리 실패한 주문은 서버가 더 처리하지 않고(skipped), AI 대신 기본 방식으로 읽은 주문은 그 결과를 받아들인다.
-- 가져오면 화면의 기본(규칙) 방식으로 읽힌다.
create function public.auto_skip_failed() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org(); v_n integer; v_m integer;
begin
  update public.auto_orders set status = 'skipped', updated_at = now() where org_id = v_org and status = 'failed';
  get diagnostics v_n = row_count;
  update public.auto_orders set ai_error = null, updated_at = now() where org_id = v_org and status = 'done' and ai_error is not null;
  get diagnostics v_m = row_count;
  return jsonb_build_object('skipped', v_n, 'accepted', v_m);
end $$;

-- 기록 화면의 "오늘 AI 사용량". limit 은 서버 자동 처리가 마지막으로 쓴 상한(자동 처리가 AI 를 부른 적이 없으면 null).
create function public.ai_usage_summary() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org(); v_day date := (now() at time zone 'Asia/Seoul')::date;
begin
  return (
    select jsonb_build_object(
      'used', count(*),
      'auto', count(*) filter (where source = 'auto'),
      'failed', count(*) filter (where ok is false),
      'input_tokens', coalesce(sum(input_tokens), 0),
      'output_tokens', coalesce(sum(output_tokens), 0),
      'cache_read_tokens', coalesce(sum(cache_read_tokens), 0),
      'tool_calls', coalesce(sum(tool_calls), 0),
      'limit', (select ai_limit from public.auto_state where org_id = v_org))
      from public.ai_calls where org_id = v_org and day = v_day);
end $$;

-- ------------------------------------------------------------ 실행 권한
revoke all on all functions in schema app_private from public;
grant execute on all functions in schema app_private to authenticated, service_role;

revoke all on function public.auto_status(), public.auto_results(integer), public.auto_retry(), public.auto_skip_failed(), public.ai_usage_summary()
  from public, anon;
grant execute on function public.auto_status(), public.auto_results(integer), public.auto_retry(), public.auto_skip_failed(), public.ai_usage_summary()
  to authenticated;
