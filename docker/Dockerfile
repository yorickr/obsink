# syntax=docker/dockerfile:1
ARG VERSION=0.1.0

FROM rust:1.100.1-alpine AS rust
RUN apk add --no-cache build-base cmake perl linux-headers ca-certificates
WORKDIR /src

FROM rust AS rust-build
COPY Cargo.toml Cargo.lock ./
COPY protocol/Cargo.toml ./protocol/
COPY server/Cargo.toml ./server/
COPY cli/Cargo.toml ./cli/
RUN mkdir -p protocol/src server/src cli/src \
    && touch protocol/src/lib.rs cli/src/lib.rs \
    && echo 'fn main() {}' > server/src/main.rs \
    && echo 'fn main() {}' > cli/src/main.rs
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    cargo build --release -p obsink-server -p obsink
ARG VERSION
COPY protocol/src ./protocol/src
COPY server/src ./server/src
COPY cli/src ./cli/src
COPY server/build.rs ./server/
COPY cli/build.rs ./cli/
COPY server/migrations ./server/migrations
COPY cli/migrations ./cli/migrations
RUN sed -i "0,/^version = /s/^version = .*/version = \"$VERSION\"/" server/Cargo.toml cli/Cargo.toml
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    find protocol/src server/src cli/src server/build.rs cli/build.rs -name '*.rs' -exec touch {} + \
    && mkdir /out \
    && cargo build --release -p obsink-server -p obsink \
    && cp target/release/obsink-server target/release/obsink /out/

FROM rust-build AS server-build
FROM rust-build AS cli-build

FROM node:26.15.1-alpine AS plugin-build
ARG VERSION
WORKDIR /src/plugin
COPY plugin/package.json plugin/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY plugin/ ./
RUN for f in manifest.json package.json; do \
      node -e 'const fs=require("fs");const f=process.argv[1];const j=JSON.parse(fs.readFileSync(f));j.version=process.argv[2];fs.writeFileSync(f,JSON.stringify(j,null,2)+"\n")' "$f" "$VERSION"; \
    done \
    && npm run build

FROM scratch AS artifacts
COPY --from=server-build /out/obsink-server /obsink-server-linux-amd64
COPY --from=cli-build /out/obsink /obsink-linux-amd64
COPY --from=plugin-build /src/plugin/main.js /src/plugin/manifest.json /

FROM alpine:3 AS cli
RUN apk add --no-cache ca-certificates
COPY --from=cli-build /out/obsink /usr/local/bin/obsink
COPY docker/obsink-cli-entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
ENV OBSINK_NO_KEYRING=1
VOLUME /config
VOLUME /vault
ENTRYPOINT ["/entrypoint.sh"]

FROM scratch AS server
COPY --from=server-build /out/obsink-server /obsink-server
COPY --from=rust /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
ENV OBSINK_BIND=0.0.0.0:8787
ENV OBSINK_DATA=/data
VOLUME /data
EXPOSE 8787
ENTRYPOINT ["/obsink-server"]
