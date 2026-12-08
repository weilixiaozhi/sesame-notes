BEGIN;

SET LOCAL lock_timeout = '5s';

-- 普通笔记的顺序键由客户端能力级别 2 引入：非空时保存非负顺序值，历史数据与旧客户端写入保持 NULL；
-- 账号密码卡片仍要求顺序键非空且非负，形状约束的其余分支不变。
ALTER TABLE public.memo_entries
  DROP CONSTRAINT memo_entries_shape_check,
  ADD CONSTRAINT memo_entries_shape_check CHECK (
    revision>=1 AND (
      (book_type='normal' AND body_format IS NOT NULL AND body_format='delta_v1' AND body IS NOT NULL AND json_typeof(body)='object' AND (order_key IS NULL OR order_key>=0))
      OR (book_type='credentials' AND body_format IS NOT NULL AND body_format='fields_v1' AND body IS NOT NULL AND json_typeof(body)='object' AND order_key IS NOT NULL AND order_key>=0)
    )
  );

COMMIT;
