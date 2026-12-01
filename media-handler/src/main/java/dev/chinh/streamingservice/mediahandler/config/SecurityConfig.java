package dev.chinh.streamingservice.mediahandler.config;

import dev.chinh.streamingservice.common.security.EnforceCsrfFilter;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationConverter;
import org.springframework.security.oauth2.server.resource.web.BearerTokenResolver;
import org.springframework.security.oauth2.server.resource.web.authentication.BearerTokenAuthenticationFilter;
import org.springframework.security.web.SecurityFilterChain;

@Configuration
@EnableWebSecurity
public class SecurityConfig {

    @Bean
    SecurityFilterChain filterChain(HttpSecurity http,
                                    @SuppressWarnings("SpringJavaInjectionPointsAutowiringInspection")
                                    BearerTokenResolver tokenResolver,
                                    JwtAuthenticationConverter jwtConverter) throws Exception {

        http
                .addFilterBefore(new EnforceCsrfFilter(), BearerTokenAuthenticationFilter.class)
                .sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .csrf(csrf -> csrf
                        .sessionAuthenticationStrategy((authentication, request, response) -> {
                            // Do nothing. This prevents Spring from clearing the
                            // CSRF token when the BearerTokenAuthenticationFilter succeeds.
                        })
                )
                .authorizeHttpRequests(auth -> auth
                        .anyRequest().hasRole("ADMIN")
                )
                .oauth2ResourceServer(oauth2 -> oauth2
                        .jwt(jwt -> jwt.jwtAuthenticationConverter(jwtConverter))
                        .bearerTokenResolver(tokenResolver)
                );
        return http.build();
    }
}
