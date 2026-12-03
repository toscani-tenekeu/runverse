# The image every project workspace runs in (one container per workspace, gVisor sandbox).
# Debian 13 slim with PHP + Composer, Node LTS + npm/pnpm/bun, Python 3 + pip/venv, Go,
# git, build tools and database command-line clients. Built by ./scripts/workspaces.sh.
FROM debian:trixie-slim

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl wget git openssh-client unzip zip xz-utils bzip2 zstd tini procps less nano vim-tiny \
      jq ripgrep file tree htop make build-essential pkg-config \
      php-cli php-mbstring php-xml php-curl php-zip php-sqlite3 php-mysql php-pgsql php-intl php-bcmath php-gd php-redis php-tokenizer \
      python3 python3-pip python3-venv python3-dev python-is-python3 \
      sqlite3 mariadb-client postgresql-client redis-tools \
      locales tzdata \
    && sed -i 's/^# *en_US.UTF-8/en_US.UTF-8/' /etc/locale.gen && locale-gen \
    && rm -rf /var/lib/apt/lists/* /usr/share/doc/* /usr/share/man/*

COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer

# Node: the newest LTS release, straight from nodejs.org. pnpm through npm (corepack is gone from newer Node).
RUN set -eux; \
    v=$(curl -fsSL https://nodejs.org/dist/index.json | jq -r '[.[] | select(.lts != false)][0].version'); \
    curl -fsSL "https://nodejs.org/dist/$v/node-$v-linux-x64.tar.xz" | tar -xJ -C /usr/local --strip-components=1 --exclude='*.md' --exclude=LICENSE; \
    npm install -g pnpm@latest && npm cache clean --force; \
    curl -fsSL -o /tmp/bun.zip https://github.com/oven-sh/bun/releases/latest/download/bun-linux-x64-baseline.zip; \
    unzip -q /tmp/bun.zip -d /tmp && mv /tmp/bun-linux-x64-baseline/bun /usr/local/bin/bun && ln -s bun /usr/local/bin/bunx && rm -rf /tmp/bun*; \
    node -v; npm -v; pnpm -v; bun -v

# MongoDB shell (standalone build).
RUN set -eux; \
    v=$(curl -fsSL https://api.github.com/repos/mongodb-js/mongosh/releases/latest | jq -r .tag_name | sed 's/^v//'); \
    curl -fsSL "https://downloads.mongodb.com/compass/mongosh-$v-linux-x64.tgz" | tar -xz -C /tmp; \
    mv /tmp/mongosh-$v-linux-x64/bin/mongosh /usr/local/bin/; rm -rf /tmp/mongosh-*; mongosh --version

# Go, latest stable.
RUN set -eux; \
    v=$(curl -fsSL 'https://go.dev/VERSION?m=text' | head -1); \
    curl -fsSL "https://go.dev/dl/$v.linux-amd64.tar.gz" | tar -xz -C /usr/local; \
    rm -rf /usr/local/go/test /usr/local/go/api /usr/local/go/doc; /usr/local/go/bin/go version

# The workspace user. HOME is a writable mount (/home/rv), the project is /workspace.
RUN useradd -m -u 1000 -s /bin/bash rv && mkdir -p /workspace && chown rv:rv /workspace
COPY docker/workspace/rootfs/ /
RUN chmod 644 /etc/rv-bashrc /usr/local/lib/rv-relay.cjs && chmod 755 /usr/local/lib/rv-templates.sh
RUN chmod 755 /usr/local/bin/rv-* && chmod 644 /etc/profile.d/runverse.sh

ENV LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 \
    PATH=/home/rv/.local/bin:/home/rv/go/bin:/home/rv/.composer/vendor/bin:/home/rv/.bun/bin:/usr/local/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    HOME=/home/rv SHELL=/bin/bash TERM=xterm-256color \
    PIP_BREAK_SYSTEM_PACKAGES=1 PIP_DISABLE_PIP_VERSION_CHECK=1 \
    NEXT_TELEMETRY_DISABLED=1 COMPOSER_NO_INTERACTION=1 npm_config_update_notifier=false \
    PHP_CLI_SERVER_WORKERS=4
USER rv
WORKDIR /workspace
EXPOSE 7070
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/rv-init"]
