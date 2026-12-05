-----------------------------------------------------
-- JWT verification for auth.lua.
-- A module, not an access_by_lua_file script: require() loads it once per worker, so the
-- caches below survive between requests (a script's top-level locals run again every request).
--
-- Per worker:
--   verified  token -> { payload, gen }  skips the RSA check for a token already verified
--   local_set decoded JWKS + built pkeys  skips JSON decode and pkey.new per request
-- Both are tied to the JWKS generation ("jwks_gen" in the shared dict). When a refresh replaces
-- the key set, or the set expires (HARD_TTL), every cached token is checked again in full,
-- so a key dropped from JWKS stops working exactly as before.
-----------------------------------------------------
local pkey     = require "resty.openssl.pkey"
local digest   = require "resty.openssl.digest"
local cjson    = require "cjson.safe"
local http     = require "resty.http"
local lrucache = require "resty.lrucache"

local _M = {}

local CACHE_DICT_NAME = "jwks_cache"
local SOFT_TTL        = 3600  -- after this the cached JWKS is refreshed, but still served meanwhile
local HARD_TTL        = 7200  -- a key dropped from JWKS stops being accepted within this, even if auth-service is down
local REFETCH_GAP     = 30    -- min seconds between JWKS fetches (unknown kid can't flood auth-service)
local EXPECTED_ISS    = "ss-media-auth" -- auth-service TokenService .issuer(...)
local EXPECTED_AUD    = "ss-media-api"  -- TokenService.AUD_ACCESS (refresh tokens carry ss-media-refresh)
-- Set per environment in streamingservice(.dev).conf: `set $jwks_url ...;`
local DEFAULT_JWKS_URL = "http://auth-service:8084/.well-known/jwks.json"
-- Verified tokens kept per worker (LRU). An entry is ~1-2 KB, so 5000 is ~10 MB per worker at most.
-- Only tokens that passed the full check are stored, so junk tokens can't fill it.
local TOKEN_CACHE_SIZE = 5000

local verified  = assert(lrucache.new(TOKEN_CACHE_SIZE))
local local_set = { gen = nil, keys = {} }   -- keys[kid] = { jwk = <table>, pub = <pkey, built on first use> }

-----------------------------------------------------
-- Base64URL decoder
-----------------------------------------------------
local function b64url_decode(input)
    if not input then return nil end
    input = input:gsub("-", "+"):gsub("_", "/")
    local pad = #input % 4
    if pad > 0 then
        input = input .. string.rep("=", 4 - pad)
    end
    return ngx.decode_base64(input)
end

-----------------------------------------------------
-- Fetch and Cache the JWKS
-- The whole key set is one dict entry, so a refresh replaces it atomically:
-- a kid removed from JWKS disappears for every worker at once.
--   "jwks_set"   = { gen, keys } as JSON, expires after HARD_TTL (not "jwks": old auth.lua stored a
--                  bare array there; a new name keeps a reload or rollback from misreading it)
--   "jwks_gen"   = id of that set, expires with it; workers compare it to drop their copies
--   "jwks_fresh" = marker, expires after SOFT_TTL; when gone, the set gets refreshed
-----------------------------------------------------
local function fetch_and_cache_jwks(dict)
    local url = ngx.var.jwks_url
    if not url or url == "" then url = DEFAULT_JWKS_URL end

    local httpc = http.new()
    httpc:set_timeout(3000)

    local res, err = httpc:request_uri(url, {
        method = "GET",
        headers = { ["Accept"] = "application/json" }
    })

    if not res or res.status ~= 200 then
        ngx.log(ngx.ERR, "Failed to fetch JWKS from ", url, ": ", err or ("HTTP " .. (res and res.status or "nil")))
        return false
    end

    local data = cjson.decode(res.body)
    if type(data) ~= "table" or type(data.keys) ~= "table" then
        ngx.log(ngx.ERR, "Invalid JWKS format from ", url)
        return false
    end

    local gen = string.format("%.3f-%d", ngx.now(), ngx.worker.pid())
    -- "jwks_set" before "jwks_gen": a worker that sees the new gen always finds the new set
    local ok, set_err = dict:set("jwks_set", cjson.encode({ gen = gen, keys = data.keys }), HARD_TTL)
    if not ok then
        ngx.log(ngx.ERR, "Failed to cache JWKS: ", set_err)
        return false
    end
    dict:set("jwks_gen", gen, HARD_TTL)
    dict:set("jwks_fresh", true, SOFT_TTL)
    return true
end

-- This worker's copy of the cached key set; decoded again only when "jwks_gen" changes
local function load_set(dict)
    local gen = dict:get("jwks_gen")
    if not gen then return nil end            -- nothing cached yet, or HARD_TTL passed
    if gen ~= local_set.gen then
        local body = dict:get("jwks_set")
        local data = body and cjson.decode(body)
        if type(data) ~= "table" or type(data.keys) ~= "table" then return nil end
        local keys = {}
        for _, k in ipairs(data.keys) do
            if type(k) == "table" and type(k.kid) == "string" then keys[k.kid] = { jwk = k } end
        end
        local_set = { gen = data.gen, keys = keys }
    end
    return local_set
end

-- Refetch at most once per REFETCH_GAP across all workers. add() fails if the lock already
-- exists, so random kids can't trigger a fetch per request.
local function try_refresh(dict)
    return dict:add("jwks_refetch_lock", true, REFETCH_GAP) and fetch_and_cache_jwks(dict)
end

-- Returns the key entry for kid and the generation it came from
local function get_key(kid)
    local dict = ngx.shared[CACHE_DICT_NAME]
    if not dict then
        ngx.log(ngx.ERR, "Shared dict '" .. CACHE_DICT_NAME .. "' not defined in nginx.conf")
        return nil
    end

    -- 1. Try Cache
    local set = load_set(dict)
    local entry = set and set.keys[kid]
    if entry and dict:get("jwks_fresh") then
        return entry, set.gen
    end

    -- 2. Stale set, unknown kid (key rotation) or empty cache: refetch
    if try_refresh(dict) then
        -- Fresh set is authoritative: a kid missing from it was revoked
        set = load_set(dict)
        entry = set and set.keys[kid]
        return entry, set and set.gen
    end

    -- 3. Another request is refetching, or the fetch failed (auth-service down):
    --    keep using the cached key (until HARD_TTL) instead of failing with 401
    return entry, set and set.gen
end

-----------------------------------------------------
-- 'aud' may be a single string or an array of strings (RFC 7519 4.1.3)
-----------------------------------------------------
local function has_audience(aud, expected)
    if aud == expected then return true end
    if type(aud) == "table" then
        for _, a in ipairs(aud) do
            if a == expected then return true end
        end
    end
    return false
end

-----------------------------------------------------
-- Map JWT alg claim to OpenSSL Digest
-----------------------------------------------------
local DIGEST = { RS256 = "SHA256", RS384 = "SHA384", RS512 = "SHA512" }

-----------------------------------------------------
-- Verify JWT (full check). Returns true, payload, gen | false, reason
-----------------------------------------------------
local function verify_jwt(jwt_str)
    local header_b64, payload_b64, sig_b64 = jwt_str:match("^([^.]+)%.([^.]+)%.([^.]+)$")
    if not header_b64 or not payload_b64 or not sig_b64 then
        return false, "Malformed JWT structure"
    end

    -- 1. Decode Header (to get 'kid' and 'alg')
    local header_json = b64url_decode(header_b64)
    local header = header_json and cjson.decode(header_json)
    if type(header) ~= "table" or type(header.kid) ~= "string" or not header.alg then
        return false, "Missing 'kid' or 'alg' in token header"
    end

    local hash_algo = DIGEST[header.alg]
    if not hash_algo then
        return false, "Unsupported algorithm: " .. tostring(header.alg)
    end

    -- 2. Retrieve Matching JWK
    local entry, gen = get_key(header.kid)
    if not entry then
        return false, "No matching public key found for kid: " .. header.kid
    end

    -- 3. Public key, built once per key set per worker.
    -- A Lua table makes pkey.new() GENERATE a new key; pass the JWK as JSON text instead
    if not entry.pub then
        local pub, err = pkey.new(cjson.encode(entry.jwk), { format = "JWK" })
        if not pub then
            return false, "Failed to parse JWK into pkey: " .. tostring(err)
        end
        entry.pub = pub
    end

    -- 4. Verify Signature
    local signature = b64url_decode(sig_b64)
    if not signature then
        return false, "Failed to decode signature"
    end

    local d = digest.new(hash_algo)
    d:update(header_b64 .. "." .. payload_b64)

    local ok, verify_err = entry.pub:verify(signature, d)
    if not ok then
        return false, "Signature verification failed: " .. tostring(verify_err)
    end

    -- 5. Decode & Validate Payload Claims
    local payload_json = b64url_decode(payload_b64)
    local payload = payload_json and cjson.decode(payload_json)
    if type(payload) ~= "table" then
        return false, "Failed to decode payload JSON"
    end

    -- Issuer must be our auth-service
    if payload.iss ~= EXPECTED_ISS then
        return false, "Unexpected issuer: " .. tostring(payload.iss)
    end

    -- Audience must be the access token's: rejects a refresh token sent as the Auth cookie
    if not has_audience(payload.aud, EXPECTED_AUD) then
        return false, "Unexpected audience: " .. tostring(cjson.encode(payload.aud))
    end

    -- Expiration is required: a token without 'exp' would otherwise be valid forever
    local now = ngx.time()
    if type(payload.exp) ~= "number" then
        return false, "Missing 'exp' claim"
    end
    if payload.exp < now then
        return false, "Token has expired"
    end

    -- Check Not Before ('nbf')
    if payload.nbf and payload.nbf > now then
        return false, "Token is not active yet"
    end

    return true, payload, gen
end

-----------------------------------------------------
-- Returns true, payload | false, reason
-- Cache hit = same token string, verified earlier by this worker against the key set that is
-- still current. The entry expires when the token does (lrucache TTL = exp - now).
-- Each hit costs one LRU lookup and two shared-dict reads; no JSON, no RSA.
-----------------------------------------------------
function _M.verify(jwt_str)
    local dict = ngx.shared[CACHE_DICT_NAME]
    local hit = verified:get(jwt_str)
    if hit and dict and hit.gen == dict:get("jwks_gen") then
        -- Past SOFT_TTL, one request refreshes the set (as without the cache), then gets the full
        -- check against the new set; a revoked kid fails there. Everyone else keeps the cached result.
        if dict:get("jwks_fresh") or not try_refresh(dict) then
            return true, hit.payload
        end
    end

    local ok, payload, gen = verify_jwt(jwt_str)
    if ok and gen then
        local ttl = payload.exp - ngx.now()
        if ttl > 0 then
            verified:set(jwt_str, { payload = payload, gen = gen }, ttl)
        end
    end
    return ok, payload
end

-- Test/benchmark hook: the full check without the token cache
_M._verify_uncached = verify_jwt

return _M
