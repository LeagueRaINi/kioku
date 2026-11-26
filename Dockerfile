# syntax=docker/dockerfile:1
#
# Kioku container image. Builds with Docker BuildKit (`docker build .`, `docker compose build`)
# and Podman/Buildah (`podman build .`), natively on linux/amd64 and linux/arm64.

# Toolchain: workspace dependencies need Rust >= 1.94 (sqlx 0.9). Keep the build on Debian 12
# (bookworm) so the binary's glibc requirement matches the distroless runtime below.
ARG RUST_VERSION=1.100

FROM docker.io/library/rust:${RUST_VERSION}-bookworm AS build

# The image already ships gcc/make/pkg-config; cmake and clang cover the C builds of aws-lc-sys
# (TLS for R2), libsqlite3-sys (bundled SQLite) and libmimalloc-sys on every architecture.
RUN apt-get update \
    && apt-get install -y --no-install-recommends cmake clang libclang-dev \
    && rm -rf /var/lib/apt/lists/*

RUN rustup target add wasm32-unknown-unknown

WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY .cargo ./.cargo
COPY crates ./crates
COPY src ./src
COPY migrations ./migrations
COPY web ./web

# Per-architecture target cache: host artifacts live in target/release regardless of the arch.
ARG TARGETARCH
ARG TARGETVARIANT

# 1. Rebuild the WASM hasher from source over the checked-in build product in web/.
# 2. Build the server; release builds embed web/ at compile time, so it must be complete first.
#    rust-embed does not track added/removed files, hence the touch for the cached target dir.
# The binary is copied out of the cache mount within this RUN (the mount is not part of the layer).
RUN --mount=type=cache,id=kioku-cargo-registry,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=kioku-cargo-git,target=/usr/local/cargo/git,sharing=locked \
    --mount=type=cache,id=kioku-target-${TARGETARCH}${TARGETVARIANT},target=/build/target,sharing=locked \
    set -eux; \
    cargo build -p kioku-hasher --target wasm32-unknown-unknown --release --locked; \
    cp target/wasm32-unknown-unknown/release/kioku_hasher.wasm web/assets/wasm/hasher.wasm; \
    touch src/web.rs; \
    cargo build --release --locked --bin kioku; \
    mkdir -p /out/data; \
    cp target/release/kioku /out/kioku

# glibc + libgcc + CA certificates (TLS to R2), no shell, uid/gid 65532 "nonroot".
FROM gcr.io/distroless/cc-debian12:nonroot

LABEL org.opencontainers.image.title="Kioku" \
      org.opencontainers.image.description="Self-hosted file sharing server (single binary, SQLite, local disk or Cloudflare R2 storage)"

COPY --from=build /out/kioku /usr/local/bin/kioku
# Owned by nonroot so a fresh named volume mounted here inherits writable ownership.
COPY --from=build --chown=65532:65532 /out/data /data

ENV KIOKU_BIND=0.0.0.0:8080 \
    KIOKU_DATA_DIR=/data

VOLUME /data
EXPOSE 8080
USER nonroot
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["/usr/local/bin/kioku", "healthcheck"]

ENTRYPOINT ["/usr/local/bin/kioku"]
