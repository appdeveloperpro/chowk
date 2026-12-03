FROM node:22-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

RUN apt-get update \
    && apt-get install --no-install-recommends -y openssl

COPY package.json package-lock.json ./
COPY prisma ./prisma
COPY prisma.config.ts ./
RUN npm ci --include=dev

COPY --chown=node:node . .
RUN npm run prisma:generate \
    && npm prune --omit=dev

USER node
EXPOSE 3000

CMD ["npm", "start"]
