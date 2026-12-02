FROM rust:1-alpine AS build
RUN apk add --no-cache build-base cmake perl linux-headers ca-certificates
WORKDIR /src
COPY server/Cargo.toml server/Cargo.lock ./
COPY server/src ./src
RUN cargo build --release

FROM scratch
COPY --from=build /src/target/release/obsync-server /obsync-server
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
ENV OBSYNC_BIND=0.0.0.0:8787
ENV OBSYNC_DATA=/data
VOLUME /data
EXPOSE 8787
ENTRYPOINT ["/obsync-server"]
