FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY server.mjs storage.mjs sample.mjs auth.mjs ./
COPY public ./public
USER node
EXPOSE 4317
CMD ["node", "server.mjs"]
