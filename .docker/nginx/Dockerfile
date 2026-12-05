# >= nginx 1.27.3 for `server <name> resolve` in upstream blocks (streamingservice.conf keepalive)
FROM openresty/openresty:1.31.8.1-0-bookworm-fat

# The base image already ships luarocks, lua-resty-lrucache, lua-resty-openssl, resty.random/string
# and cjson; only lua-resty-http is missing. It is pure Lua, so nothing is compiled.
# Pinned so a rebuild doesn't silently pick up a new release.
RUN luarocks install lua-resty-http 0.18.0-0

# Copy Lua scripts after the install so a Lua edit doesn't redo it (fallback only: compose mounts
# ../.docker/nginx/lua over this dir read-only, so Lua changes need just `openresty -s reload`)
COPY lua/ /usr/local/openresty/nginx/lua/

# Documentation only: the actual bindings are the `ports:` entries in compose
EXPOSE 80 443
