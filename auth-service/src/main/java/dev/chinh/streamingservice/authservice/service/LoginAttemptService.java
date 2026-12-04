package dev.chinh.streamingservice.authservice.service;

import lombok.RequiredArgsConstructor;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Service;

import java.time.Duration;
import java.util.Locale;

@Service
@RequiredArgsConstructor
public class LoginAttemptService {

    private static final int USER_MAX_FAILURES = 5;
    private static final int IP_MAX_FAILURES   = 20;   // several users can share one IP (NAT, office)
    private static final Duration WINDOW  = Duration.ofMinutes(15);
    private static final Duration LOCKOUT = Duration.ofMinutes(10);

    private final StringRedisTemplate redis;

    public boolean isBlocked(String username, String ip) {
        return redis.hasKey(blockKey("user", normalize(username))) || redis.hasKey(blockKey("ip", ip));
    }

    // Clears the user's counter only: clearing the IP counter would let an attacker reset it
    // by logging in to their own account between guesses.
    public void recordSuccess(String username) {
        redis.delete(attemptsKey("user", normalize(username)));
    }

    public void recordFailure(String username, String ip) {
        recordFailure("user", normalize(username), USER_MAX_FAILURES);
        recordFailure("ip", ip, IP_MAX_FAILURES);
    }

    private void recordFailure(String type, String id, int maxFailures) {
        String key = attemptsKey(type, id);
        Long failures = redis.opsForValue().increment(key);
        if (failures == null) return;
        if (failures == 1) {
            redis.expire(key, WINDOW);
        }
        if (failures >= maxFailures) {
            redis.opsForValue().set(blockKey(type, id), "1", LOCKOUT);
            redis.delete(key);
        }
    }

    private static String normalize(String username) {
        return username.trim().toLowerCase(Locale.ROOT);
    }

    private static String attemptsKey(String type, String id) {
        return "login_attempts:" + type + ":" + id;
    }

    private static String blockKey(String type, String id) {
        return "login_block:" + type + ":" + id;
    }
}
