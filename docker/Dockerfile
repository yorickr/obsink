FROM rust:1-alpine AS build
RUN apk add --no-cache build-base cmake perl linux-headers ca-certificates
WORKDIR /src
COPY protocol/Cargo.toml ./protocol/
COPY protocol/src ./protocol/src
COPY server/Cargo.toml server/Cargo.lock ./server/
COPY server/src ./server/src
WORKDIR /src/server
RUN cargo build --release

FROM scratch
COPY --from=build /src/server/target/release/obsink-server /obsink-server
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
ENV OBSINK_BIND=0.0.0.0:8787
ENV OBSINK_DATA=/data
VOLUME /data
EXPOSE 8787
ENTRYPOINT ["/obsink-server"]
