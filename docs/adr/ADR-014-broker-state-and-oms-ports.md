# ADR-014 합성 브로커 상태 문서와 OMS 포트 (api-m4-approval-execution)

- 결정 1 — **브로커 쪽 상태는 문서 하나**: `SyntheticBroker`(유일한 egress, `api/src/adapters/broker/synthetic.ts`)는 주문·체결 스크립트·장애 주입 계획·시작 잔고를 `BrokerDoc` 한 덩어리로 읽고 고친다. memory는 프로세스 안, PostgreSQL은 `synbroker.sb_state` 한 행(`SELECT … FOR UPDATE`, 마이그레이션 `0003_oms_broker`)이다. ADR-14의 `sb_order`·`sb_fill` 등 개별 표는 쓰지 않는다(같은 내용을 문서가 담고, memory와 PostgreSQL이 같은 코드를 돈다). 제출 횟수는 `receivedSubmits`로, 호출 횟수는 `qh.broker_call_log`로 센다.
- 결정 2 — **OMS 포트**(`api/src/app/oms-ports.ts`): 승인 소비·예약·intent·attempt·outbox·감사는 `OmsStore.transact`의 한 트랜잭션에서만 바뀐다. 구현은 memory(직렬 + 스냅샷 롤백)와 PostgreSQL(계좌 행 `SELECT … FOR UPDATE`) 둘이고 같은 시험을 둘에 돌린다. 트랜잭션 안의 읽기는 같은 클라이언트(`PgStore.boundTo`)로 한다 — 대기 중인 요청이 연결을 하나 더 잡아 풀이 마르는 일이 없다(20개 동시 요청 시험, 풀 8개).
- 결정 3 — **감사·브로커 호출 기록은 롤백과 무관하게 남는다**: 거부(인증 실패·규칙 거부)는 트랜잭션 밖에서 기록하고, 성공 감사는 트랜잭션 안에서 기록해 함께 커밋된다. `broker_call_log`는 egress가 바로 남긴다(유실·timeout·429도 한 줄).
- 결정 4 — **취소 확정은 조회로만**: `qh cancel`은 CANCEL_PENDING으로 두고 예약을 유지한다. 브로커가 다음 조회에서 CANCELED로 확인해야 잔여 예약이 풀린다. 취소 요청 뒤 방출된 체결은 CANCEL_PENDING 중에도 반영된다.
- 결정 5 — **결제는 `qh settle`이 SETTLEMENT 사건으로**: 가상 시계 ≥ settle_at(체결 다음 합성 거래일 개장)인 매도 TRADE마다 `settle:<fill_id>` 사건을 붙인다(재실행은 효과 0). 브로커 스냅샷은 시계로 미결제를 결제로 옮기므로, 시계가 settle_at을 지났는데 `qh settle`을 안 했으면 대사는 BLOCKED다(원장이 낡았다는 뜻).
- 결정 6 — **재시작 복구**: 프로세스 시작(`openPgRuntime`)에서 SUBMITTING에 멈춘 주문을 UNKNOWN으로 바꾸고 세션을 RECOVERY_REQUIRED로 둔다. 재개는 대사 READY 뒤 수동 `qh resume`뿐이다.
