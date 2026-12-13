-- Waline-EO EdgeOne Makers PostgreSQL Schema (Part 1/3: Tables, Sequences, Indexes, RLS)
-- Execute in Makers PostgreSQL SQL Editor BEFORE db/02-waline-rpcs-query.sql.

CREATE SEQUENCE IF NOT EXISTS public.wl_comment_seq;

CREATE TABLE IF NOT EXISTS public.wl_comment (
  id int CHECK (id > 0) NOT NULL DEFAULT NEXTVAL('public.wl_comment_seq'),
  user_id int DEFAULT NULL,
  comment text,
  insertedAt timestamp(0) without time zone NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ip varchar(100) DEFAULT '',
  link varchar(255) DEFAULT NULL,
  mail varchar(255) DEFAULT NULL,
  nick varchar(255) DEFAULT NULL,
  pid int DEFAULT NULL,
  rid int DEFAULT NULL,
  sticky numeric DEFAULT NULL,
  status varchar(50) NOT NULL DEFAULT '',
  "like" int DEFAULT NULL,
  ua text,
  url varchar(255) DEFAULT NULL,
  createdAt timestamp(0) without time zone NULL DEFAULT CURRENT_TIMESTAMP,
  updatedAt timestamp(0) without time zone NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id)
);

CREATE INDEX IF NOT EXISTS idx_wl_comment_rid_url_status ON public.wl_comment (rid, url, status);
CREATE INDEX IF NOT EXISTS idx_wl_comment_url_status ON public.wl_comment (url, status);
CREATE INDEX IF NOT EXISTS idx_wl_comment_insertedat ON public.wl_comment (insertedat DESC);
CREATE INDEX IF NOT EXISTS idx_wl_comment_mail ON public.wl_comment (mail);
CREATE INDEX IF NOT EXISTS idx_wl_comment_user_id ON public.wl_comment (user_id);

CREATE SEQUENCE IF NOT EXISTS public.wl_counter_seq;

CREATE TABLE IF NOT EXISTS public.wl_counter (
  id int CHECK (id > 0) NOT NULL DEFAULT NEXTVAL('public.wl_counter_seq'),
  time int DEFAULT NULL,
  reaction0 int DEFAULT NULL,
  reaction1 int DEFAULT NULL,
  reaction2 int DEFAULT NULL,
  reaction3 int DEFAULT NULL,
  reaction4 int DEFAULT NULL,
  reaction5 int DEFAULT NULL,
  reaction6 int DEFAULT NULL,
  reaction7 int DEFAULT NULL,
  reaction8 int DEFAULT NULL,
  url varchar(255) NOT NULL DEFAULT '',
  createdAt timestamp(0) without time zone NULL DEFAULT CURRENT_TIMESTAMP,
  updatedAt timestamp(0) without time zone NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id)
);

CREATE INDEX IF NOT EXISTS idx_wl_counter_url ON public.wl_counter (url);

CREATE SEQUENCE IF NOT EXISTS public.wl_users_seq;

CREATE TABLE IF NOT EXISTS public.wl_users (
  id int CHECK (id > 0) NOT NULL DEFAULT NEXTVAL('public.wl_users_seq'),
  display_name varchar(255) NOT NULL DEFAULT '',
  email varchar(255) NOT NULL DEFAULT '',
  password varchar(255) NOT NULL DEFAULT '',
  type varchar(50) NOT NULL DEFAULT '',
  label varchar(255) DEFAULT NULL,
  url varchar(255) DEFAULT NULL,
  avatar text DEFAULT NULL,
  github varchar(255) DEFAULT NULL,
  twitter varchar(255) DEFAULT NULL,
  facebook varchar(255) DEFAULT NULL,
  google varchar(255) DEFAULT NULL,
  weibo varchar(255) DEFAULT NULL,
  qq varchar(255) DEFAULT NULL,
  oidc varchar(255) DEFAULT NULL,
  huawei varchar(255) DEFAULT NULL,
  "2fa" varchar(32) DEFAULT NULL,
  createdAt timestamp(0) without time zone NULL DEFAULT CURRENT_TIMESTAMP,
  updatedAt timestamp(0) without time zone NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id)
);

CREATE INDEX IF NOT EXISTS idx_wl_users_email ON public.wl_users (email);

ALTER TABLE public.wl_comment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wl_counter ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wl_users ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.wl_comment, public.wl_counter, public.wl_users FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.wl_comment_seq, public.wl_counter_seq, public.wl_users_seq FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.wl_comment, public.wl_counter, public.wl_users TO service_role;
GRANT USAGE, SELECT, UPDATE ON SEQUENCE public.wl_comment_seq, public.wl_counter_seq, public.wl_users_seq TO service_role;
