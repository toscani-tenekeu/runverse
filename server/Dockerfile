# Runverse API server (Rust). Same port, environment and data folder as api/Dockerfile: a drop-in replacement.

FROM rust:1-alpine AS build
# C toolchain for the bundled SQLite and the TLS crypto backend.
RUN apk add --no-cache build-base cmake perl
WORKDIR /src
# Dependencies first, so a code change does not rebuild them.
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs && touch src/lib.rs \
    && cargo build --release --locked && rm -rf src
COPY src ./src
COPY tests ./tests
RUN touch src/main.rs src/lib.rs && cargo build --release --locked \
    && strip target/release/runverse-server

FROM alpine:3
# busybox (with wget, used by scripts/rv-admin.sh) comes with Alpine; ca-certificates for KmerHosting and Turnstile.
RUN apk add --no-cache ca-certificates \
    && addgroup -g 1000 runverse && adduser -D -u 1000 -G runverse runverse \
    && mkdir /data && chown runverse:runverse /data
WORKDIR /app
# Set by scripts/deploy.sh; without them /api/version falls back to the crate version and "unknown".
ARG RUNVERSE_VERSION=""
ARG RUNVERSE_COMMIT=""
ENV RUNVERSE_VERSION=$RUNVERSE_VERSION RUNVERSE_COMMIT=$RUNVERSE_COMMIT
COPY --from=build /src/target/release/runverse-server /usr/local/bin/runverse-server
USER runverse
EXPOSE 3000
CMD ["runverse-server"]
