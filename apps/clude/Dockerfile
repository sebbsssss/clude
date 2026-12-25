# The whole of Clude in one small image. Build it in this folder:
#   docker build -t clude . && docker run -p 3000:3000 --env-file .env clude

FROM node:22-slim AS pages
WORKDIR /clude/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY plans.json /clude/
COPY web ./
RUN node build.mjs

FROM rust:1.97.0-slim-bookworm AS program
WORKDIR /clude
COPY . .
COPY --from=pages /clude/web/dist web/dist
RUN cargo build --release --locked

FROM debian:bookworm-slim
# Whom to trust when calling Anthropic, Stripe and the others.
COPY --from=program /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=program /clude/target/release/clude /usr/local/bin/clude
USER 65534:65534
ENV PORT=3000
EXPOSE 3000
CMD ["clude"]
