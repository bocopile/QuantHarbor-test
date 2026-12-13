# QuantHarbor-test API (SYNTHETIC ONLY). Node 24는 TypeScript를 그대로 실행한다(빌드 단계 없음).
# 이미지에는 비밀값이 없다. DATABASE_URL은 실행할 때 환경 변수로 받는다(없으면 memory 저장소, health가 PROVISIONAL).
# 마이그레이션은 서버가 시작할 때 하지 않는다: 같은 이미지로 `node scripts/migrate.ts up`을 따로 돌린다.
FROM node:24-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:24-slim
ENV NODE_ENV=production PORT=4310
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY fixtures ./fixtures
COPY migrations ./migrations
COPY scripts/migrate.ts ./scripts/migrate.ts
USER node
EXPOSE 4310
CMD ["node", "src/http/server.ts"]
