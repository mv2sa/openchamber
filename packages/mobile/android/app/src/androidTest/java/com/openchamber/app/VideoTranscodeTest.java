package com.openchamber.app;

import static org.junit.Assert.*;

import android.content.Context;
import android.media.MediaMetadataRetriever;
import android.os.Handler;
import android.os.HandlerThread;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.junit.Assume;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Supply a synthetic HEVC movie in the debug app's cache as described in android/DOCUMENTATION.md. */
@RunWith(AndroidJUnit4.class)
public class VideoTranscodeTest {
    @Test
    public void exportAndCancelOnDevice() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        File input = new File(context.getCacheDir(), "fixture.mov");
        Assume.assumeTrue("HEVC fixture required", input.isFile());
        assertTrue(input.length() > VideoTranscodePlugin.SAVED);
        HandlerThread thread = new HandlerThread("video-test");
        thread.start();
        Handler queue = new Handler(thread.getLooper());
        try {
            for (int limit : new int[] { VideoTranscodePlugin.SAVED, VideoTranscodePlugin.DIRECT, 0 }) {
                boolean cancel = limit == 0;
                Result result = new Result();
                VideoTranscodePlugin.Export export = new VideoTranscodePlugin.Export(
                    context, queue, input, cancel ? VideoTranscodePlugin.SAVED : limit, result);
                queue.post(() -> {
                    export.start();
                    if (cancel) export.release();
                });
                try {
                    assertTrue("Timed out", result.done.await(3, TimeUnit.MINUTES));
                    if (cancel) {
                        assertNull(result.file);
                        assertNotNull(result.error);
                    } else {
                        assertNull(result.error, result.error);
                        assertTrue(result.file.length() > 0 && result.file.length() <= limit);
                        MediaMetadataRetriever probe = new MediaMetadataRetriever();
                        try {
                            probe.setDataSource(result.file.getAbsolutePath());
                            assertEquals("yes", probe.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_VIDEO));
                            assertEquals("yes", probe.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO));
                        } finally {
                            probe.release();
                        }
                    }
                } finally {
                    CountDownLatch released = new CountDownLatch(1);
                    queue.post(() -> { export.release(); released.countDown(); });
                    assertTrue(released.await(30, TimeUnit.SECONDS));
                    if (result.file != null) assertFalse(result.file.exists());
                    assertTrue(input.exists());
                }
            }
        } finally {
            thread.quitSafely();
        }
    }

    private static final class Result implements VideoTranscodePlugin.Results {
        final CountDownLatch done = new CountDownLatch(1);
        String error;
        File file;

        public void progress(double fraction, boolean retry) {}
        public void finish(File file, String error) {
            this.file = file;
            this.error = error;
            done.countDown();
        }
    }
}
