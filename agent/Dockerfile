FROM node:24.20.0-alpine AS build
WORKDIR /build
COPY package*.json ./
RUN npm ci
COPY src src
COPY scripts scripts
RUN npm run build

FROM node:24.20.0-alpine
COPY --from=build /build/dist /app/dist
USER node
ENTRYPOINT ["node","/app/dist/cli.mjs","serve","--public-dir","/public","--host","0.0.0.0"]
