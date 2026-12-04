local pkey   = require "resty.openssl.pkey"
local digest = require "resty.openssl.digest"
local cjson  = require "cjson.safe"
local http   = require "resty.http"

local CACHE_DICT_NAME = "jwks_cache"
local SOFT_TTL        = 3600  -- after this the cached JWKS is refreshed, but still served meanwhile
local HARD_TTL        = 7200  -- a key dropped from JWKS stops being accepted within this, even if auth-service is down
local REFETCH_GAP     = 30    -- min seconds between JWKS fetches (unknown kid can't flood auth-service)
local EXPECTED_ISS    = "ss-media-auth" -- auth-service TokenService .issuer(...)
local EXPECTED_AUD    = "ss-media-api"  -- TokenService.AUD_ACCESS (refresh tokens carry ss-media-refresh)
-- Set per environment in streamingservice(.dev).conf: `set $jwks_url ...;`
local DEFAULT_JWKS_URL = "http://auth-service:8084/.well-known/jwks.json"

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
--   "jwks"       = JSON array of keys, expires after HARD_TTL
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
        return nil
    end

    local data = cjson.decode(res.body)
    if type(data) ~= "table" or type(data.keys) ~= "table" then
        ngx.log(ngx.ERR, "Invalid JWKS format from ", url)
        return nil
    end

    local ok, set_err = dict:set("jwks", cjson.encode(data.keys), HARD_TTL)
    if not ok then
        ngx.log(ngx.ERR, "Failed to cache JWKS: ", set_err)
    else
        dict:set("jwks_fresh", true, SOFT_TTL)
    end

    return data.keys
end

local function find_key(keys, kid)
    if type(keys) ~= "table" then return nil end
    for _, key in ipairs(keys) do
        if key.kid == kid then
            return key
        end
    end
    return nil
end

local function get_jwk_by_kid(kid)
    local dict = ngx.shared[CACHE_DICT_NAME]
    if not dict then
        ngx.log(ngx.ERR, "Shared dict '" .. CACHE_DICT_NAME .. "' not defined in nginx.conf")
        return nil
    end

    -- 1. Try Cache
    local cached = dict:get("jwks")
    local key = cached and find_key(cjson.decode(cached), kid)
    if key and dict:get("jwks_fresh") then
        return key
    end

    -- 2. Stale set, unknown kid (key rotation) or empty cache: refetch, but at most once per
    --    REFETCH_GAP across all workers. add() fails if the lock already exists, so random kids
    --    can't trigger a fetch per request.
    if dict:add("jwks_refetch_lock", true, REFETCH_GAP) then
        local keys = fetch_and_cache_jwks(dict)
        if keys then
            -- Fresh set is authoritative: a kid missing from it was revoked
            return find_key(keys, kid)
        end
    end

    -- 3. Another request is refetching, or the fetch failed (auth-service down):
    --    keep using the cached key (until HARD_TTL) instead of failing with 401
    return key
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
local function get_digest_name(alg)
    local map = {
        RS256 = "SHA256",
        RS384 = "SHA384",
        RS512 = "SHA512"
    }
    return map[alg]
end

-----------------------------------------------------
-- Verify JWT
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

    local hash_algo = get_digest_name(header.alg)
    if not hash_algo then
        return false, "Unsupported algorithm: " .. tostring(header.alg)
    end

    -- 2. Retrieve Matching JWK
    local jwk = get_jwk_by_kid(header.kid)
    if not jwk then
        return false, "No matching public key found for kid: " .. header.kid
    end

    -- 3. Construct Public Key directly using lua-resty-openssl
    -- A Lua table makes pkey.new() GENERATE a new key; pass the JWK as JSON text instead
    local pub, err = pkey.new(cjson.encode(jwk), { format = "JWK" })
    if not pub then
        return false, "Failed to parse JWK into pkey: " .. tostring(err)
    end

    -- 4. Verify Signature
    local signature = b64url_decode(sig_b64)
    if not signature then
        return false, "Failed to decode signature"
    end

    local d = digest.new(hash_algo)
    d:update(header_b64 .. "." .. payload_b64)

    local ok, verify_err = pub:verify(signature, d)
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

    return true, payload
end

-----------------------------------------------------
-- Entry Point
-----------------------------------------------------
-- Details go to the error log (warn); the client gets a fixed message only
local function deny(status, error_code, message)
    ngx.status = status
    ngx.header["Content-Type"] = "application/json"
    ngx.say(cjson.encode({ error = error_code, message = message }))
    return ngx.exit(status)
end

local raw_jwt = ngx.var.cookie_Auth
if not raw_jwt then
    return deny(401, "unauthorized", "Missing Auth cookie")
end

local jwt_str = raw_jwt:gsub("%s+", "")
local valid, result = verify_jwt(jwt_str)

if not valid then
    ngx.log(ngx.WARN, "JWT validation failed: ", result)
    return deny(401, "unauthorized", "Invalid or expired token")
end

-- Validate user ID
local user_id = result.sub
if type(user_id) ~= "string" and type(user_id) ~= "number" then
    return deny(403, "forbidden", "Missing sub claim")
end

-- Export variable for downstream proxy_pass
ngx.var.jwt_user_id = tostring(user_id)
