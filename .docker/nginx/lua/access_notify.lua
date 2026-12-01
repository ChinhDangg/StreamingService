-----------------------------------------------------
-- Tell workers that cached media (RAM chunks) was just served,
-- so its last-access time is refreshed and it isn't evicted.
--
-- Call from log_by_lua_block (runs after the response is sent):
--   * only successful responses count (auth failures / rate limits are skipped)
--   * at most one call per user + media every DEDUPE_TTL seconds
--     (an HLS video is hundreds of segment requests)
-----------------------------------------------------
local http   = require "resty.http"
local random = require "resty.random"
local rstr   = require "resty.string"

local _M = {}

local DEDUPE_DICT = "access_dedupe"
local DEDUPE_TTL  = 30 -- seconds
local OK_STATUS   = { [200] = true, [206] = true, [304] = true }

-- Matches the Resolution enum in common (original, p2160 ... p144).
-- Anything else (e.g. "preview") would be rejected by Spring with 400.
function _M.is_resolution(s)
    return s ~= nil and (s == "original" or s:match("^p%d+$") ~= nil)
end

local function post(premature, url, jwt)
    if premature then return end

    -- workers enforces a double-submit CSRF check on POST (header == cookie).
    -- This is a server-to-server call, so a fresh random value satisfies it.
    local csrf = rstr.to_hex(random.bytes(16))

    local httpc = http.new()
    httpc:set_timeout(2000)
    local res, err = httpc:request_uri(url, {
        method  = "POST",
        headers = {
            ["Authorization"] = "Bearer " .. jwt,
            ["Cookie"]        = "XSRF-TOKEN=" .. csrf,
            ["X-XSRF-TOKEN"]  = csrf,
        },
        keepalive_timeout = 10000,
        keepalive_pool    = 10,
    })

    if not res then
        ngx.log(ngx.ERR, "access notify failed: ", err, " url=", url)
    elseif res.status >= 300 then
        ngx.log(ngx.ERR, "access notify rejected: HTTP ", res.status, " url=", url)
    end
end

-- base_url: e.g. "http://workers:8080"
-- kind:     "video" | "album" | "album-vid"
-- ...:      path segments in the order InternalController expects (decoded; escaped here)
function _M.send(base_url, kind, ...)
    if not OK_STATUS[ngx.status] then return end

    local user = ngx.var.jwt_user_id
    local jwt  = ngx.var.cookie_Auth
    if not user or user == "" or not jwt then return end

    local segs = { ... }
    for i = 1, #segs do
        segs[i] = ngx.escape_uri(segs[i])
    end
    local path = "/internal/access/" .. kind .. "/" .. table.concat(segs, "/")

    local dict = ngx.shared[DEDUPE_DICT]
    if dict then
        local ok, err = dict:add(user .. path, true, DEDUPE_TTL)
        if not ok and err == "exists" then return end
    else
        ngx.log(ngx.WARN, "lua_shared_dict '", DEDUPE_DICT, "' missing; notifying without dedupe")
    end

    local ok, err = ngx.timer.at(0, post, base_url .. path, (jwt:gsub("%s+", "")))
    if not ok then
        ngx.log(ngx.ERR, "access notify timer failed: ", err)
    end
end

return _M
