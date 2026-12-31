FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-openpyxl \
    libreoffice-calc \
    ca-certificates \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace
COPY workspace/ /workspace/materials/
RUN chown -R root:root /workspace/materials \
    && chmod 0555 /workspace/materials \
    && find /workspace/materials -type f -exec chmod 0444 {} + \
    && mkdir -p /workspace/output/ic_review /var/lib/fcb-grading \
    && chown -R node:node /workspace/output \
    && chmod -R 0755 /workspace/output \
    && chmod 1777 /var/lib/fcb-grading \
    && mkdir -p /logs/verifier \
    && chown -R node:node /logs \
    && chmod 0755 /logs /logs/verifier

USER node
CMD ["/bin/bash"]
