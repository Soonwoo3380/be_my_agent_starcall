FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY AGENT-INSTRUCTIONS.md ./
COPY src/ ./src/
COPY core/ ./core/
COPY data/ ./data/
USER node
ENV HOST=0.0.0.0 PORT=8000
EXPOSE 8000
CMD ["node", "src/http.mjs"]
