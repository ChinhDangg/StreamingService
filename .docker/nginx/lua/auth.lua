-- Entry point for access_by_lua_file. Kept thin: the logic and its per-worker caches live in
-- jwt_auth.lua, because this file's top-level code runs again on every request.
local cjson    = require "cjson.safe"
local jwt_auth = require "jwt_auth"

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
local valid, result = jwt_auth.verify(jwt_str)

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
