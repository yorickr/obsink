# syntax=docker/dockerfile:1
FROM rust:1.100.1-alpine AS rust
RUN apk add --no-cache build-base cmake perl linux-headers ca-certificates
WORKDIR /src

FROM rust AS build
COPY protocol/Cargo.toml ./protocol/
COPY protocol/src ./protocol/src
COPY server/Cargo.toml server/Cargo.lock ./server/
COPY server/src ./server/src
COPY cli/Cargo.toml cli/Cargo.lock ./cli/
COPY cli/src ./cli/src
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/server/target,sharing=locked \
    --mount=type=cache,target=/src/cli/target,sharing=locked \
    mkdir /out \
    && cd /src/server && cargo build --release && cp target/release/obsink-server /out/ \
    && cd /src/cli && cargo build --release && cp target/release/obsink /out/

FROM node:26.14.0-alpine AS plugin-build
WORKDIR /plugin
COPY plugin/package.json plugin/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY plugin/ ./
RUN npm run build

FROM node:26.14.0-alpine AS node

FROM rust AS test
RUN apk add --no-cache libstdc++
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
COPY . .
COPY --from=plugin-build /plugin/node_modules plugin/node_modules
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/protocol/target,sharing=locked \
    --mount=type=cache,target=/src/server/target,sharing=locked \
    --mount=type=cache,target=/src/cli/target,sharing=locked \
    cd /src/server && cargo build --examples && cargo build \
    && cd /src/cli && cargo build \
    && cd /src/protocol && cargo test --features testkit \
    && cd /src/server && cargo test \
    && cd /src/cli && cargo test \
    && cd /src/plugin && npm test

FROM scratch AS artifacts
COPY --from=build /out/obsink-server /obsink-server-linux-amd64
COPY --from=build /out/obsink /obsink-linux-amd64
COPY --from=plugin-build /plugin/main.js /plugin/manifest.json /

FROM alpine:3 AS cli
RUN apk add --no-cache ca-certificates
COPY --from=build /out/obsink /usr/local/bin/obsink
COPY docker/obsink-cli-entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
ENV OBSINK_NO_KEYRING=1
VOLUME /config
VOLUME /vault
ENTRYPOINT ["/entrypoint.sh"]

FROM scratch AS server
COPY --from=build /out/obsink-server /obsink-server
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
ENV OBSINK_BIND=0.0.0.0:8787
ENV OBSINK_DATA=/data
VOLUME /data
EXPOSE 8787
ENTRYPOINT ["/obsink-server"]
