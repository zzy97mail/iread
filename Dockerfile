# syntax=docker/dockerfile:1

# 1) Build the web frontend and emit it into server/webdist for go:embed.
FROM node:24-alpine AS webbuild
WORKDIR /src/web
RUN npm install -g pnpm@11.28.5
COPY web/package.json web/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY web/ ./
RUN mkdir -p ../server/webdist && pnpm run build:server

# 2) Build the Go server with the generated web assets embedded.
FROM golang:1.25-alpine AS serverbuild
WORKDIR /src/server
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
COPY --from=webbuild /src/server/webdist ./webdist
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/iread-server .

# 3) Small runtime image. SQLite data and local blobs live in /data.
FROM alpine:3.22
RUN apk add --no-cache ca-certificates tzdata \
    && addgroup -S iread && adduser -S -G iread -h /data iread
WORKDIR /app
COPY --from=serverbuild /out/iread-server /app/iread-server
RUN mkdir -p /data && chown -R iread:iread /data
USER iread
ENV IREAD_ADDR=0.0.0.0:8787 \
    IREAD_DATA_DIR=/data
EXPOSE 8787
VOLUME ["/data"]
ENTRYPOINT ["/app/iread-server"]
