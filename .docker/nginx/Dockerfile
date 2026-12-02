FROM openresty/openresty:1.27.1.2-0-bookworm-fat

# Copy Lua scripts (fallback only: compose mounts ../.docker/nginx/lua over this dir read-only,
# so Lua changes need just `openresty -s reload`, not a rebuild)
COPY lua/ /usr/local/openresty/nginx/lua/

RUN apt-get update && apt-get install -y \
        luarocks \
        gcc \
        make \
        libpcre3-dev \
        libssl-dev \
        git \
    && luarocks install lua-resty-http \
    && luarocks install lua-resty-jwt \
    && luarocks install lua-resty-lrucache \
    && luarocks install lua-resty-openssl \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# Documentation only: the actual bindings are the `ports:` entries in compose
EXPOSE 80 443