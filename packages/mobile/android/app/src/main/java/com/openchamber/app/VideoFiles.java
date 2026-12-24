package com.openchamber.app;

import java.io.File;
import java.io.IOException;
import java.util.UUID;

/** Private, transient files. Android sets java.io.tmpdir to this app's cache. */
final class VideoFiles {
    private static final File ROOT = new File(System.getProperty("java.io.tmpdir"), "oc-video");
    private static boolean swept;

    static synchronized File destination(String extension) throws IOException {
        if (!ROOT.isDirectory() && !ROOT.mkdirs()) throw new IOException("Video cache unavailable");
        if (!swept) {
            // No share survives process death: the restored intent is read again.
            File[] abandoned = ROOT.listFiles();
            if (abandoned != null) for (File file : abandoned) file.delete();
            swept = true;
        }
        return new File(ROOT, UUID.randomUUID() + extension);
    }
}
