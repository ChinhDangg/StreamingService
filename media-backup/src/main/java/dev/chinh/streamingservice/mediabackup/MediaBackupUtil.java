package dev.chinh.streamingservice.mediabackup;

import dev.chinh.streamingservice.common.OSUtil;
import dev.chinh.streamingservice.common.data.ContentMetaData;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;

@Component
public class MediaBackupUtil {

    @Value( "${media.backup.location}")
    private String MEDIA_BACKUP_LOCATION;

    public String addRootToPath(String path) {
        if (path.isBlank())
            return addBackupLocationToPath(ContentMetaData.MEDIA_BUCKET);
        return addBackupLocationToPath(ContentMetaData.MEDIA_BUCKET + "/" + path);
    }

    public String addTrashDirToPath(String path) {
        final String TRASH_DIR_NAME = "_Trash_";
        if (path.isBlank())
            return addBackupLocationToPath(TRASH_DIR_NAME);
        return addBackupLocationToPath(TRASH_DIR_NAME + "/" + path);
    }

    public String addThumbnailDirToPath(String path) {
        return addBackupLocationToPath(ContentMetaData.THUMBNAIL_BUCKET + "/" + path);
    }


    public void createDefaultRootDir() throws IOException {
        final Path rootDirPath = Paths.get(addRootToPath(""));
        if (!Files.exists(rootDirPath))
            Files.createDirectories(rootDirPath);
    }

    public void createDefaultTrashDir() throws IOException {
        final Path trashDirPath = Paths.get(addTrashDirToPath(""));
        if (!Files.exists(trashDirPath))
            Files.createDirectories(trashDirPath);
    }

    private String addBackupLocationToPath(String path) {
        return OSUtil.normalizePath(MEDIA_BACKUP_LOCATION, path);
    }
}
