package dev.chinh.streamingservice.frontend.config;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.access.intercept.AuthorizationFilter;

@Configuration
@EnableWebSecurity
public class SecurityConfig {

    @Bean
    SecurityFilterChain filterChain(HttpSecurity http,
                                    JwtRefreshFilter refreshFilter) throws Exception {
        http
                .sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .authorizeHttpRequests(auth -> auth
                        .requestMatchers("/page/upload/**", "/page/modify/**", "/static/js/upload/**").hasRole("ADMIN")
                        .requestMatchers(
                                "/page/login", "/static/js/login/login.js",
                                "/static/css/tailwind.css"
                        ).permitAll()
                        .anyRequest().authenticated()
                )
                // JwtRefreshFilter is the only authenticator: the resource-server filter would reject an
                // expired cookie with 401 before a refresh could happen
                .addFilterBefore(refreshFilter, AuthorizationFilter.class);
        //        SecurityContextHolderFilter
        //        ...
        //        BearerTokenAuthenticationFilter   <-- extracts & authenticates JWT
        //        JwtRefreshFilter                  <-- custom filter (after it)
        //        AuthorizationFilter               <-- checks roles / access
        //        ExceptionTranslationFilter
        return http.build();
    }
}
