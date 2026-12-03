# syntax=docker/dockerfile:1
FROM rust:1.100.1-alpine AS rust
RUN apk add --no-cache build-base cmake perl linux-headers ca-certificates
WORKDIR /src

FROM rust AS server-build
COPY protocol/Cargo.toml ./protocol/
COPY protocol/src ./protocol/src
COPY server/Cargo.toml server/Cargo.lock ./server/
COPY server/src ./server/src
COPY server/examples ./server/examples
WORKDIR /src/server
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=server-release,target=/src/server/target,sharing=locked \
    mkdir /out \
    && cargo build --release && cp target/release/obsink-server /out/ \
    && cargo build --release --examples && cp target/release/examples/mock_issuer /out/

FROM rust AS cli-build
COPY protocol/Cargo.toml ./protocol/
COPY protocol/src ./protocol/src
COPY cli/Cargo.toml cli/Cargo.lock ./cli/
COPY cli/src ./cli/src
WORKDIR /src/cli
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=cli-release,target=/src/cli/target,sharing=locked \
    mkdir /out && cargo build --release && cp target/release/obsink /out/

FROM node:26.14.0-alpine AS plugin-build
WORKDIR /src/plugin
COPY plugin/package.json plugin/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY plugin/ ./
RUN npm run build

FROM rust AS protocol-test
COPY protocol ./protocol
WORKDIR /src/protocol
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=protocol-test,target=/src/protocol/target,sharing=locked \
    cargo test --features testkit && touch /done

FROM rust AS server-test
COPY protocol ./protocol
COPY server ./server
WORKDIR /src/server
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=server-test,target=/src/server/target,sharing=locked \
    cargo test && touch /done

FROM rust AS cli-test
COPY protocol ./protocol
COPY cli ./cli
COPY --from=server-build /out/mock_issuer ./server/target/debug/examples/mock_issuer
COPY --from=server-build /out/obsink-server /bin/obsink-server
ENV OBSINK_SERVER_BIN=/bin/obsink-server
WORKDIR /src/cli
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=cli-test,target=/src/cli/target,sharing=locked \
    cargo test && touch /done

FROM plugin-build AS plugin-test
RUN apk add --no-cache sqlite
COPY protocol/vectors /src/protocol/vectors
COPY --from=server-build /out/mock_issuer /src/server/target/debug/examples/mock_issuer
COPY --from=server-build /out/obsink-server /src/server/target/debug/obsink-server
COPY --from=cli-build /out/obsink /bin/obsink
ENV OBSINK_CLI_BIN=/bin/obsink
RUN npm test && touch /done

FROM scratch AS test
COPY --from=protocol-test /done /protocol
COPY --from=server-test /done /server
COPY --from=cli-test /done /cli
COPY --from=plugin-test /done /plugin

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
