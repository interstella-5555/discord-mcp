FROM oven/bun:1.4.5
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY src ./src
ENV HOME=/home/bun
USER bun
CMD ["bun", "--no-env-file", "src/http.ts"]
