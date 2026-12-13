# ADR-003 Decimal 값 객체

- 결정: 자체 `Decimal`(bigint 계수 + scale)과 `Money`·`Price`·`Quantity`(정수 lot)·`FxRate`. 외부 decimal 라이브러리는 쓰지 않는다.
- 입력 규칙: decimal 문자열만 받는다(계약 Decimal 정규식 `^-?(0|[1-9][0-9]*)(\.[0-9]+)?$`). JS number는 값이 무엇이든 `DECIMAL_NUMBER_INPUT`, NaN·Infinity는(숫자·문자열 모두) `DECIMAL_NOT_FINITE`, 형식 오류는 `DECIMAL_INVALID_FORMAT`, 소수 10자리·정수 28자리 초과는 `DECIMAL_SCALE_EXCEEDED`(DB numeric(38,10)).
- 필드 규칙: 모르는 필드 `SCHEMA_UNKNOWN_FIELD`, 필수 누락 `SCHEMA_REQUIRED_FIELD_MISSING`. 통화는 USD·KRW만(`CURRENCY_UNSUPPORTED`). 다른 통화끼리의 + − 비교는 `CURRENCY_MISMATCH`. 통화 변환은 검증된 `FxRate.convert`로만 한다. 가격은 0보다 커야 한다(`PRICE_NOT_POSITIVE`). 수량은 정수 문자열(`QUANTITY_NOT_INTEGER`, lot 배수 `QUANTITY_LOT_VIOLATION`).
- 반올림: 자릿수를 줄이거나 나눌 때 모드(HALF_EVEN·HALF_UP·HALF_DOWN·DOWN·UP·FLOOR·CEILING)를 반드시 넘긴다. 기본값이 없고 모르는 모드는 던진다. 통화 표시 자릿수는 USD 2·KRW 0.
- 금지: domain에서 `parseFloat`·`Number()`·`new Number`·단항 `+`는 ESLint가 막는다.
- 이유: CORE-01/AC-3. 흔한 decimal 라이브러리는 number 입력을 받아 들여 float 우회를 막기 어렵다. 필요한 연산은 + − × 비교와 제한된 나눗셈뿐이다.
