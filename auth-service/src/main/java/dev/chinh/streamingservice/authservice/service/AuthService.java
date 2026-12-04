package dev.chinh.streamingservice.authservice.service;

import dev.chinh.streamingservice.authservice.constant.Role;
import dev.chinh.streamingservice.authservice.entity.User;
import dev.chinh.streamingservice.authservice.repository.UserRepository;
import dev.chinh.streamingservice.authservice.user.SecurityUser;
import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseCookie;
import org.springframework.security.authentication.AuthenticationManager;
import org.springframework.security.authentication.BadCredentialsException;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.Authentication;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.web.csrf.CookieCsrfTokenRepository;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Base64;

@Slf4j
@Service
@RequiredArgsConstructor
public class AuthService {

    private final AuthenticationManager authenticationManager;
    private final TokenService tokenService;
    private final PasswordEncoder passwordEncoder;

    private final UserRepository userRepository;
    private final LoginAttemptService loginAttemptService;

    public void authenticateLogin(AuthenticationRequest authRequest, HttpServletRequest request, HttpServletResponse response) throws IOException {
        String isValid = authRequest.isValid(true);
        if (isValid != null) {
            log.info("Invalid login request: {}", isValid);
            logout(response);
            response.setStatus(HttpStatus.UNAUTHORIZED.value());
            response.getWriter().println(isValid);
            return;
        }

        String username = new String(Base64.getDecoder().decode(authRequest.username()), StandardCharsets.UTF_8);
        String password = new String(Base64.getDecoder().decode(authRequest.password()), StandardCharsets.UTF_8);

        String ip = request.getRemoteAddr();
        if (loginAttemptService.isBlocked(username, ip)) {
            response.setStatus(HttpStatus.TOO_MANY_REQUESTS.value());
            response.getWriter().println("Too many login attempts. Try again later");
            return;
        }

        UsernamePasswordAuthenticationToken authToken = new UsernamePasswordAuthenticationToken(username, password);
        Authentication authentication;
        try {
            authentication = authenticationManager.authenticate(authToken);
        } catch (BadCredentialsException e) {
            loginAttemptService.recordFailure(username, ip);
            logout(response);
            response.setStatus(HttpStatus.UNAUTHORIZED.value());
            response.getWriter().println("Invalid username or password");
            return;
        }

        loginAttemptService.recordSuccess(username);
        addCsrfCookie(request, response);

        tokenService.issueTokenCookies((SecurityUser) authentication.getPrincipal(), response);
        response.setStatus(HttpServletResponse.SC_OK);
    }

    public void logout(HttpServletResponse response) {
        expireCookie(response, TokenService.ACCESS_AUTH_COOKIE_NAME);
        expireCookie(response, TokenService.REFRESH_AUTH_COOKIE_NAME);
        expireCookie(response, "XSRF-TOKEN");
        response.setStatus(HttpServletResponse.SC_NO_CONTENT);
    }

    public void getRefreshAccessToken(HttpServletRequest request, HttpServletResponse response) {
        ResponseCookie refreshCookie = tokenService.getRefreshAccessToken(request);
        if (refreshCookie == null) {
            logout(response);
            response.setStatus(HttpServletResponse.SC_UNAUTHORIZED);
            return;
        }
        addCsrfCookie(request, response);
        response.addHeader(HttpHeaders.SET_COOKIE, refreshCookie.toString());
        response.setStatus(HttpServletResponse.SC_OK);
    }

    private void expireCookie(HttpServletResponse response, String name) {
        Cookie cookie = new Cookie(name, null);
        cookie.setPath("/");
        cookie.setMaxAge(0);
        cookie.setSecure(false); // change to true in production
        cookie.setAttribute("SameSite", "Strict");

        response.addCookie(cookie);
    }

    private CsrfToken addCsrfCookie(HttpServletRequest request, HttpServletResponse response) {
        // add csrf token
        CookieCsrfTokenRepository csrfRepo = CookieCsrfTokenRepository.withHttpOnlyFalse();
        csrfRepo.setCookieCustomizer(cookie -> cookie
                .sameSite("Strict")
                .path("/")
        );
        CsrfToken csrfToken = csrfRepo.generateToken(request);
        csrfRepo.saveToken(csrfToken, request, response);
        return csrfToken;
    }

    @Transactional
    public void createNewUser(String email, String password, Role role, String name) {
        AuthenticationRequest request = new AuthenticationRequest(email, password);
        String isValid = request.isValid(false);
        if (isValid != null) {
            log.info("Invalid request with create new user: {}", isValid);
            throw new BadCredentialsException(isValid);
        }

        User user = new User();
        user.setEmail(email);
        user.setPassword(passwordEncoder.encode(password));
        user.setUsername(name);
        user.setRole(role);
        userRepository.save(user);
    }
}
