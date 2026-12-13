FROM oven/bun:1.4.5 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY src ./src
RUN bun run build

FROM oven/bun:1.4.5-slim
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY --from=build /app/public ./public
COPY src/server.ts src/model.ts src/index.html src/style.css ./src/
USER bun
EXPOSE 8787
CMD ["bun", "run", "src/server.ts"]
