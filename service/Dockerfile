FROM python:3.13-slim AS dws-release

RUN set -eu; \
    version=v1.0.71; \
    architecture="$(dpkg --print-architecture)"; \
    case "$architecture" in \
      amd64) checksum=5fbd26ca9861cefef071b02c0bde05826abb9bc48226bc4644d8f6d3d34dce2f ;; \
      arm64) checksum=615b8d5eea72961b008b4b5cbc7c734c6ef88e5d4615e0320deba067cd48d851 ;; \
      *) echo "DingTalk Workspace CLI does not support Linux $architecture" >&2; exit 1 ;; \
    esac; \
    archive=/tmp/dws.tar.gz; \
    release=https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/releases/download; \
    python -c 'import sys; from pathlib import Path; from urllib.request import urlopen; Path(sys.argv[2]).write_bytes(urlopen(sys.argv[1], timeout=60).read())' \
      "$release/$version/dws-linux-$architecture.tar.gz" "$archive"; \
    printf '%s  %s\n' "$checksum" "$archive" | sha256sum -c -; \
    mkdir /dws-release; \
    tar -xzf "$archive" -C /dws-release ./dws ./LICENSE ./NOTICE; \
    chmod 0755 /dws-release/dws; \
    rm "$archive"

FROM python:3.13-slim AS lark-release

RUN set -eu; \
    version=1.0.100; \
    architecture="$(dpkg --print-architecture)"; \
    case "$architecture" in \
      amd64) checksum=cd7363f731c9e5dd2becd909837922cffea8aad229d581a84eb13c6aa0ce6808 ;; \
      arm64) checksum=166e95ffaec34f82123f50316480250329884c09e71a6f92313047e2c5c3fa5d ;; \
      *) echo "Lark CLI does not support Linux $architecture" >&2; exit 1 ;; \
    esac; \
    archive=/tmp/lark-cli.tar.gz; \
    release=https://github.com/larksuite/cli/releases/download; \
    python -c 'import sys; from pathlib import Path; from urllib.request import urlopen; Path(sys.argv[2]).write_bytes(urlopen(sys.argv[1], timeout=60).read())' \
      "$release/v$version/lark-cli-$version-linux-$architecture.tar.gz" "$archive"; \
    printf '%s  %s\n' "$checksum" "$archive" | sha256sum -c -; \
    mkdir /lark-release; \
    tar -xzf "$archive" -C /lark-release lark-cli LICENSE; \
    chmod 0755 /lark-release/lark-cli; \
    rm "$archive"

FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    DATA_DIR=/data \
    PUBLIC_DIR=/public \
    DWS_CONFIG_DIR=/var/lib/swu-dws/config \
    DWS_KEYCHAIN_DIR=/var/lib/swu-dws/keychain \
    HOME=/var/lib/swu-home \
    LARKSUITE_CLI_DATA_DIR=/var/lib/swu-home/.lark-cli/keychain

WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt \
    && mkdir -p /data /public \
    && chown 10001:10001 /data /public \
    && chmod 0700 /data \
    && install -d -o 10001 -g 10001 -m 0700 \
       /var/lib/swu-dws "$DWS_CONFIG_DIR" "$DWS_KEYCHAIN_DIR" \
       "$HOME" "$HOME/.lark-cli" "$LARKSUITE_CLI_DATA_DIR"
COPY --from=dws-release /dws-release/dws /usr/local/bin/dws
COPY --from=dws-release /dws-release/LICENSE /dws-release/NOTICE /usr/local/share/doc/dws/
COPY --from=lark-release /lark-release/lark-cli /usr/local/bin/lark-cli
COPY --from=lark-release /lark-release/LICENSE /usr/local/share/doc/lark-cli/LICENSE
COPY swu_notice/ ./swu_notice/
COPY config/profile.yaml config/sources.yaml config/sessions.yaml ./config/

USER 10001:10001
ENTRYPOINT ["python", "-m", "swu_notice"]
CMD ["daemon"]
