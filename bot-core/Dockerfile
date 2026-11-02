FROM node:22-alpine AS builder

WORKDIR /app
COPY package*.json tsconfig*.json ./
RUN npm ci
COPY src ./src
COPY dist/index.js ./dist/index.js
RUN npx tsc -p tsconfig.build.json

FROM node:22-alpine

WORKDIR /app
RUN apk add --no-cache ffmpeg
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist

EXPOSE 3000
CMD ["node", "dist/index.js"]
