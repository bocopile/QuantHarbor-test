-- 0003_oms_broker: 합성 브로커의 "브로커 쪽 상태"를 문서 한 행(jsonb)으로 둔다(ADR-14 보강).
-- 시나리오 스크립트(체결 목록)·장애 주입 계획·주문·시작 잔고가 이 문서에 있고, 갱신은 행 잠금(SELECT … FOR UPDATE) 아래 한 번에 하나씩이다.
-- 0001의 sb_order·sb_fill 등 개별 표는 쓰지 않는다(문서 하나가 같은 내용을 담는다). 빈 표에서도, 이미 행이 있는 표에서도 적용된다.
CREATE TABLE synbroker.sb_state (
  id         smallint PRIMARY KEY CHECK (id = 1),
  doc        jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO synbroker.sb_state (id, doc) VALUES (1, '{"seq":0,"orders":{},"scripts":[],"plans":[],"baseline":{}}'::jsonb);
