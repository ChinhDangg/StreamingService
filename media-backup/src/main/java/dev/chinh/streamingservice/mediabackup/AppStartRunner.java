package dev.chinh.streamingservice.mediabackup;

import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Paths;

@Slf4j
@Component
@RequiredArgsConstructor
public class AppStartRunner implements ApplicationRunner {

    private final MediaBackupUtil mediaBackupUtil;

    @Value("${media.backup.location}")
    private String backupLocation;

    @Value("${backup.enabled}")
    private String backupEnabled;

    @Override
    public void run(ApplicationArguments args) throws IOException {
        if (!Boolean.parseBoolean(backupEnabled)) {
            log.info("Media backup is disabled.");
            return;
        }

        if (Files.notExists(Paths.get(backupLocation))) {
            throw new RuntimeException("Media backup path does not exist");
        } else {
            log.info("Media backup path exists");
        }

        mediaBackupUtil.createDefaultRootDir();
        log.info("Created root dir for backup");
        mediaBackupUtil.createDefaultTrashDir();
        log.info("Created trash dir for backup");
    }
}
