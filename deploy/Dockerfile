FROM golang:1.27 AS go-build
WORKDIR /src
COPY service/go.mod service/go.sum ./
RUN go mod download
COPY service/cmd ./cmd
COPY service/internal ./internal
RUN CGO_ENABLED=0 go build -trimpath -o /out/ ./cmd/openkvm ./cmd/openkvm-migrate

FROM debian:trixie-slim AS service
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl genisoimage guestfs-tools linux-image-amd64 iproute2 iputils-ping libvirt-clients \
      netcat-openbsd nftables openssh-client openvswitch-common ovn-common qemu-utils \
    && rm -rf /var/lib/apt/lists/*
ENV LIBGUESTFS_BACKEND=direct
COPY --from=go-build /out/ /usr/local/bin/
ENTRYPOINT ["/usr/local/bin/openkvm"]

FROM node:24-bookworm-slim AS web-build
WORKDIR /src
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM nginx:stable-alpine AS web
ENV OPENKVM_WEB_BIND_ADDRESS=127.0.0.1 OPENKVM_WEB_PORT=8088 OPENKVM_API_PORT=8080 NGINX_ENVSUBST_FILTER=^OPENKVM_
COPY --chmod=0755 deploy/19-openkvm-tls.envsh /docker-entrypoint.d/19-openkvm-tls.envsh
COPY deploy/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=web-build /src/dist/ /usr/share/nginx/html/
