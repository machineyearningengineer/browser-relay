FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium nodejs libnss3-tools openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /spike
