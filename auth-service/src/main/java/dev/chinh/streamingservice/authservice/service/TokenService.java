package dev.chinh.streamingservice.authservice.service;

import dev.chinh.streamingservice.authservice.user.SecurityUser;
import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseCookie;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.oauth2.jwt.*;
import org.springframework.stereotype.Service;

import java.time.Instant;
import java.util.Arrays;
import java.util.List;

@Slf4j
@Service
@RequiredArgsConstructor
public class TokenService {

    private final JwtEncoder jwtEncoder;
    private final JwtDecoder jwtDecoder;
    private final JpaUserDetailService userDetailsService;
    private final StringRedisTemplate redisTemplate;

    public static final String AUD_ACCESS  = "ss-media-api";
    public static final String AUD_REFRESH = "ss-media-refresh";

    private String generateToken(SecurityUser securityUser, long tokenExpirySeconds, String audience) {
        Instant now = Instant.now();

        List<String> roles = securityUser.getAuthorities().stream()
                .map(GrantedAuthority::getAuthority)
                .toList();

        JwtClaimsSet claimsSet = JwtClaimsSet.builder()
                .issuer("ss-media-auth") // auth-service name
                .audience(List.of(audience))
                .issuedAt(now)
                .expiresAt(now.plusSeconds(tokenExpirySeconds))
                .subject(securityUser.getUserId().toString())
                .claim("roles", roles)
                .build();

        return this.jwtEncoder.encode(JwtEncoderParameters.from(claimsSet)).getTokenValue();
    }

    public static final String ACCESS_AUTH_COOKIE_NAME = "Auth";
    public static final String REFRESH_AUTH_COOKIE_NAME = "Refresh";

    private ResponseCookie makeAuthenticateCookie(SecurityUser securityUser, String cookieName, long expirySeconds, String audience) {

        String token = generateToken(securityUser, expirySeconds, audience);
        return ResponseCookie.from(cookieName, token)
                .maxAge(expirySeconds + 60)
                .httpOnly(true)
                .sameSite("Strict")
                .secure(true)
                .path("/")
                .build();
    }

    private ResponseCookie makeRefreshTokenCookie(SecurityUser securityUser) {
        return makeAuthenticateCookie(securityUser, REFRESH_AUTH_COOKIE_NAME, 24 * 60 * 60, AUD_REFRESH); // 24 hours
    }

    private ResponseCookie makeAccessTokenCookie(SecurityUser securityUser) {
        return makeAuthenticateCookie(securityUser, ACCESS_AUTH_COOKIE_NAME, 60 * 15, AUD_ACCESS); // 15 minutes
    }

    public void issueTokenCookies(SecurityUser securityUser, HttpServletResponse response) {
        ResponseCookie refreshCookie = makeRefreshTokenCookie(securityUser);
        ResponseCookie accessCookie = makeAccessTokenCookie(securityUser);
        log.info("Refresh Cookie: {}", refreshCookie);
        log.info("Access Cookie: {}", (accessCookie));

        redisTemplate.opsForValue().set("refresh:" + securityUser.getUserId(), refreshCookie.getValue());

        response.addHeader(HttpHeaders.SET_COOKIE, refreshCookie.toString());
        response.addHeader(HttpHeaders.SET_COOKIE, accessCookie.toString());
    }

    public ResponseCookie getRefreshAccessToken(HttpServletRequest request) {
        Cookie[] cookies = request.getCookies();
        if (cookies == null) {
            log.info("No cookies found");
            return null;
        }
        Cookie refreshCookie = Arrays.stream(cookies)
                .filter(c -> REFRESH_AUTH_COOKIE_NAME.equals(c.getName()))
                .findFirst()
                .orElse(null);
        String refreshTokenCookie = refreshCookie != null ? refreshCookie.getValue() : null;

        if (refreshTokenCookie == null) {
            log.info("No refresh token cookie in request");
            return null;
        }

        long userId;
        try {
            Jwt jwt = jwtDecoder.decode(refreshTokenCookie);
            List<String> aud = jwt.getAudience();
            if (aud == null || !aud.contains(AUD_REFRESH)) {
                log.info("Not a refresh token given");
                return null;
            }
            userId = Long.parseLong(jwt.getSubject());
        } catch (JwtException e) {
            log.info("Invalid refresh token cookie: {}", e.getMessage());
            return null;
        }

        SecurityUser user = userDetailsService.findById(userId).orElse(null);
        if (user == null) {
            log.info("User not found with id: {}", userId);
            return null;
        }

        String storedRefreshToken = redisTemplate.opsForValue().get("refresh:" + userId);

        if (storedRefreshToken != null && storedRefreshToken.equals(refreshTokenCookie)) {
            String csrfTokenHeader = request.getHeader("X-XSRF-TOKEN");
            Cookie csrfCookie = Arrays.stream(request.getCookies())
                    .filter(c -> "XSRF-TOKEN".equals(c.getName()))
                    .findFirst()
                    .orElse(null);
            String csrfTokenCookie = csrfCookie != null ? csrfCookie.getValue() : null;
            if (csrfTokenHeader != null && csrfTokenHeader.equals(csrfTokenCookie)) {
                return makeAccessTokenCookie(user);
            }
            log.info("CSRF token mismatch: {} {}", csrfTokenHeader, csrfTokenCookie);
            return null;
        }
        log.info("Refresh token mismatch: {} {}", storedRefreshToken, refreshTokenCookie);
        return null;
    }
}
