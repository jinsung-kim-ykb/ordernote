-- 오더노트 1단계 (3/3): AI 호출 기록과 유통사별 하루 상한
--
--  * Edge Function(extract)만 쓴다. 브라우저(authenticated)는 자기 유통사의 기록을 읽을 수만 있다.
--  * ai_begin_call 이 "상한 확인 + 호출 기록 + 프롬프트에 쓸 품목 사전·직전 주문 읽기"를 한 번에 한다.
--    같은 유통사의 호출은 orgs 행 잠금으로 줄 세워서, 동시에 여러 건이 와도 상한을 넘지 못한다.
--  * 하루의 경계는 한국 시간(Asia/Seoul) 자정이다.

create table public.ai_calls (
  id bigint generated always as identity primary key,
  org_id uuid not null references public.orgs (id) on delete cascade,
  user_id uuid,
  at timestamptz not null default now(),
  day date not null default ((now() at time zone 'Asia/Seoul')::date),
  model text not null default '',
  ok boolean,              -- null = 결과가 아직 기록되지 않음
  input_tokens integer,
  output_tokens integer,
  error text
);
create index ai_calls_org_day_idx on public.ai_calls (org_id, day);

alter table public.ai_calls enable row level security;
create policy ai_calls_select_own on public.ai_calls for select to authenticated
  using (org_id = (select app_private.current_org()));
revoke all on public.ai_calls from anon, authenticated;
grant select on public.ai_calls to authenticated;
grant all on public.ai_calls to service_role;

-- 서버 함수 전용. p_user 는 서버 함수가 검증한 JWT 의 사용자 ID 다.
create function public.ai_begin_call(p_user uuid, p_limit integer, p_model text default '') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid;
  v_day date := (now() at time zone 'Asia/Seoul')::date;
  v_used integer;
  v_id bigint;
begin
  select org_id into v_org from public.members where user_id = p_user;
  if v_org is null then return jsonb_build_object('ok', false, 'reason', 'no_org'); end if;
  perform 1 from public.orgs where id = v_org for update;   -- 같은 유통사의 호출을 줄 세운다
  select count(*) into v_used from public.ai_calls where org_id = v_org and day = v_day;
  if v_used >= greatest(coalesce(p_limit, 0), 0) then
    return jsonb_build_object('ok', false, 'reason', 'daily_limit', 'used', v_used, 'limit', p_limit);
  end if;
  insert into public.ai_calls (org_id, user_id, day, model) values (v_org, p_user, v_day, left(coalesce(p_model, ''), 60))
    returning id into v_id;
  return jsonb_build_object(
    'ok', true, 'call_id', v_id, 'org_id', v_org, 'used', v_used + 1, 'limit', p_limit,
    'workspace', (select data from public.workspaces where org_id = v_org),
    'session', (select data from public.sessions where org_id = v_org));
end $$;

create function public.ai_finish_call(p_id bigint, p_ok boolean, p_input_tokens integer default null,
                                      p_output_tokens integer default null, p_error text default null) returns void
language sql security definer set search_path = '' as $$
  update public.ai_calls
     set ok = p_ok, input_tokens = p_input_tokens, output_tokens = p_output_tokens, error = left(p_error, 200)
   where id = p_id
$$;

revoke all on function public.ai_begin_call(uuid, integer, text), public.ai_finish_call(bigint, boolean, integer, integer, text)
  from public, anon, authenticated;
grant execute on function public.ai_begin_call(uuid, integer, text), public.ai_finish_call(bigint, boolean, integer, integer, text)
  to service_role;

-- 화면에 "오늘 AI 호출 N건"을 보여 주기 위한 읽기 전용 함수.
create function public.ai_usage_today() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org();
begin
  return jsonb_build_object('used', (
    select count(*) from public.ai_calls where org_id = v_org and day = (now() at time zone 'Asia/Seoul')::date));
end $$;
revoke all on function public.ai_usage_today() from public, anon;
grant execute on function public.ai_usage_today() to authenticated;
