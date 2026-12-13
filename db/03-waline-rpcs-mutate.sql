-- Waline-EO EdgeOne Makers PostgreSQL RPCs (Part 3/3: Delete, Atomic Counters & Sequence Sync)
-- Execute in Makers PostgreSQL SQL Editor AFTER db/02-waline-rpcs-query.sql.

CREATE OR REPLACE FUNCTION public.waline_delete(p_table text, p_where jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_where text; v_del int;
BEGIN
  IF p_table NOT IN ('wl_comment','wl_counter','wl_users') THEN RAISE EXCEPTION 'invalid_table: %', p_table; END IF;
  v_where := public._waline_build_where(p_table, p_where);
  EXECUTE format('DELETE FROM public.%I WHERE %s', p_table, v_where);
  GET DIAGNOSTICS v_del = ROW_COUNT;
  RETURN jsonb_build_object('deleted', v_del);
END;
$$;

CREATE OR REPLACE FUNCTION public.waline_counter_change(p_url text, p_field text DEFAULT 'time', p_action text DEFAULT 'inc')
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_f text := lower(COALESCE(p_field, 'time'));
  v_act text := lower(COALESCE(p_action, 'inc'));
  v_id int;
  v_val int;
BEGIN
  IF v_f NOT IN ('time','reaction0','reaction1','reaction2','reaction3','reaction4','reaction5','reaction6','reaction7','reaction8') THEN
    RAISE EXCEPTION 'invalid_counter_field: %', p_field;
  END IF;
  IF v_act NOT IN ('inc','desc') THEN RAISE EXCEPTION 'invalid_action: %', p_action; END IF;

  SELECT id INTO v_id FROM public.wl_counter WHERE url = COALESCE(p_url, '') ORDER BY id ASC LIMIT 1 FOR UPDATE;
  IF v_id IS NULL THEN
    IF v_act = 'desc' THEN RETURN to_jsonb(0); END IF;
    EXECUTE format('INSERT INTO public.wl_counter (url, %I, createdat, updatedat) VALUES ($1, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) RETURNING %I', v_f, v_f)
      USING COALESCE(p_url, '') INTO v_val;
    RETURN to_jsonb(COALESCE(v_val, 1));
  END IF;

  IF v_act = 'desc' THEN
    EXECUTE format('UPDATE public.wl_counter SET %I = GREATEST(COALESCE(%I, 1) - 1, 0), updatedat = CURRENT_TIMESTAMP WHERE id = $1 RETURNING %I', v_f, v_f, v_f)
      USING v_id INTO v_val;
  ELSE
    EXECUTE format('UPDATE public.wl_counter SET %I = COALESCE(%I, 0) + 1, updatedat = CURRENT_TIMESTAMP WHERE id = $1 RETURNING %I', v_f, v_f, v_f)
      USING v_id INTO v_val;
  END IF;
  RETURN to_jsonb(COALESCE(v_val, 0));
END;
$$;

CREATE OR REPLACE FUNCTION public.waline_comment_adjust_like(p_id int, p_delta int)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_row jsonb;
BEGIN
  UPDATE public.wl_comment
  SET "like" = GREATEST(COALESCE("like", 0) + COALESCE(p_delta, 0), 0), updatedat = CURRENT_TIMESTAMP
  WHERE id = p_id
  RETURNING row_to_json(wl_comment)::jsonb INTO v_row;
  RETURN v_row;
END;
$$;

CREATE OR REPLACE FUNCTION public.waline_sync_sequences()
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_c int; v_k int; v_u int;
BEGIN
  SELECT MAX(id) INTO v_c FROM public.wl_comment;
  IF v_c IS NULL THEN PERFORM setval('public.wl_comment_seq', 1, false); ELSE PERFORM setval('public.wl_comment_seq', v_c, true); END IF;

  SELECT MAX(id) INTO v_k FROM public.wl_counter;
  IF v_k IS NULL THEN PERFORM setval('public.wl_counter_seq', 1, false); ELSE PERFORM setval('public.wl_counter_seq', v_k, true); END IF;

  SELECT MAX(id) INTO v_u FROM public.wl_users;
  IF v_u IS NULL THEN PERFORM setval('public.wl_users_seq', 1, false); ELSE PERFORM setval('public.wl_users_seq', v_u, true); END IF;

  RETURN jsonb_build_object('wl_comment', COALESCE(v_c, 0), 'wl_counter', COALESCE(v_k, 0), 'wl_users', COALESCE(v_u, 0));
END;
$$;

REVOKE ALL ON FUNCTION public.waline_delete(text,jsonb), public.waline_counter_change(text,text,text), public.waline_comment_adjust_like(int,int), public.waline_sync_sequences() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.waline_delete(text,jsonb), public.waline_counter_change(text,text,text), public.waline_comment_adjust_like(int,int), public.waline_sync_sequences() TO service_role;
