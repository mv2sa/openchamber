package com.openchamber.app;

import android.content.Context;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.os.Handler;
import android.os.HandlerThread;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.effect.FrameDropEffect;
import androidx.media3.effect.Presentation;
import androidx.media3.transformer.AudioEncoderSettings;
import androidx.media3.transformer.Composition;
import androidx.media3.transformer.DefaultEncoderFactory;
import androidx.media3.transformer.EditedMediaItem;
import androidx.media3.transformer.EditedMediaItemSequence;
import androidx.media3.transformer.Effects;
import androidx.media3.transformer.ExportException;
import androidx.media3.transformer.ExportResult;
import androidx.media3.transformer.ProgressHolder;
import androidx.media3.transformer.Transformer;
import androidx.media3.transformer.VideoEncoderSettings;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;

/** One background looper owns all disk writes, Transformer calls and cancellations. */
@CapacitorPlugin(name = "VideoTranscode")
public class VideoTranscodePlugin extends Plugin {
    private final HandlerThread thread = new HandlerThread("video-export");
    private final HashMap<String, Job> jobs = new HashMap<>();
    private Handler queue;

    @Override
    public void load() {
        thread.start();
        queue = new Handler(thread.getLooper());
    }

    @Override
    protected void handleOnDestroy() {
        queue.post(() -> {
            for (Job job : jobs.values()) job.release();
            jobs.clear();
            thread.quitSafely();
        });
    }

    @PluginMethod
    public void begin(PluginCall call) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
            || getBridge().getConfig().isUsingLegacyBridge()) {
            call.reject("Video bridge unavailable");
            return;
        }
        queue.post(() -> {
            String id = call.getString("id");
            int size = call.getInt("size", 0);
            String source = call.getString("source");
            if (id == null || id.length() != 36 || jobs.containsKey(id) || jobs.size() >= 2
                || size <= 0 || size > SharedPayloadStore.MAX_VIDEO_BYTES) {
                call.reject("Invalid video job");
                return;
            }
            try {
                File input = source == null ? VideoFiles.destination(".mov") : SharedPayloadStore.pendingVideo(source);
                if (input == null || (source != null && input.length() != size)) {
                    call.reject("Missing video");
                    return;
                }
                jobs.put(id, new Job(input, source == null, size));
                call.resolve();
            } catch (IOException error) {
                call.reject("Video storage unavailable");
            }
        });
    }

    @PluginMethod
    public void append(PluginCall call) {
        queue.post(() -> {
            Job job = jobs.get(call.getString("id"));
            String chunk = call.getString("chunk");
            if (job == null || !job.ownsInput || job.started || chunk == null || chunk.length() > 256 * 1024
                || job.input.length() + chunk.length() > job.size) {
                call.reject("Invalid video chunk");
                return;
            }
            try (FileOutputStream output = new FileOutputStream(job.input, true)) {
                output.write(chunk.getBytes(StandardCharsets.ISO_8859_1));
            } catch (IOException error) {
                call.reject("Video storage unavailable");
                return;
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void compress(PluginCall call) {
        queue.post(() -> {
            String id = call.getString("id");
            Job job = jobs.get(id);
            int limit = call.getInt("targetBytes", 0);
            if (job == null || job.started || job.input.length() != job.size || !validLimit(limit)) {
                call.reject("Invalid video job");
                return;
            }
            job.started = true;
            job.export = new Export(getContext(), queue, job.input, limit, new Results() {
                public void progress(double fraction, boolean retry) {
                    JSObject data = new JSObject();
                    data.put("id", id);
                    data.put("fraction", fraction);
                    data.put("retry", retry);
                    notifyListeners("progress", data);
                }

                public void finish(File output, String error) {
                    JSObject result = new JSObject();
                    if (error != null) result.put("error", error);
                    else {
                        result.put("path", output.getAbsolutePath());
                        result.put("size", output.length());
                    }
                    call.resolve(result);
                }
            });
            job.export.start();
        });
    }

    @PluginMethod
    public void release(PluginCall call) {
        queue.post(() -> {
            Job job = jobs.remove(call.getString("id"));
            if (job != null) job.release();
            call.resolve();
        });
    }

    private static final class Job {
        final File input;
        final boolean ownsInput;
        final int size;
        boolean started;
        Export export;

        Job(File input, boolean ownsInput, int size) {
            this.input = input;
            this.ownsInput = ownsInput;
            this.size = size;
        }

        void release() {
            if (export != null) export.release();
            if (ownsInput) input.delete();
        }
    }

    static final int DIRECT = 20 * 1024 * 1024;
    static final int SAVED = 100 * 1024 * 1024;
    static boolean validLimit(int bytes) {
        return bytes == DIRECT || bytes == SAVED;
    }

    interface Results {
        void progress(double fraction, boolean retry);
        void finish(File output, String error);
    }

    static final class Export implements Transformer.Listener, Runnable {
        private final Context context;
        private final Handler queue;
        private final File input;
        private final int limit;
        private final Results results;
        private final ProgressHolder progress = new ProgressHolder();
        private Transformer transformer;
        private Composition composition;
        private File output;
        private int bitrate;
        private boolean retry;
        private boolean finished;

        Export(Context context, Handler queue, File input, int limit, Results results) {
            this.context = context;
            this.queue = queue;
            this.input = input;
            this.limit = limit;
            this.results = results;
        }

        void start() {
            MediaMetadataRetriever probe = new MediaMetadataRetriever();
            try {
                probe.setDataSource(input.getAbsolutePath());
                long duration = Long.parseLong(probe.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION));
                int width = Integer.parseInt(probe.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH));
                int height = Integer.parseInt(probe.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT));
                String rotation = probe.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION);
                if ("90".equals(rotation) || "270".equals(rotation)) {
                    int tmp = width;
                    width = height;
                    height = tmp;
                }
                if (duration <= 0 || width < 2 || height < 2) {
                    finish("decode");
                    return;
                }
                boolean audio = "yes".equals(probe.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO));
                int resolution = limit == DIRECT ? 720 : 1080;
                bitrate = (int) Math.min(12_000_000, 6800L * limit / duration - (audio ? 80_000 : 0));
                if (bitrate < 400_000) {
                    finish("tooLong");
                    return;
                }
                double scale = Math.min(1, Math.min((double) resolution / Math.min(width, height),
                    resolution * 16.0 / 9 / Math.max(width, height)));
                Presentation size = Presentation.createForWidthAndHeight(
                    Math.max(2, (int) (width * scale) & ~1), Math.max(2, (int) (height * scale) & ~1),
                    Presentation.LAYOUT_SCALE_TO_FIT);
                EditedMediaItem item = new EditedMediaItem.Builder(MediaItem.fromUri(Uri.fromFile(input)))
                    .setEffects(new Effects(Collections.emptyList(), Arrays.asList(size, FrameDropEffect.createDefaultFrameDropEffect(30))))
                    .build();
                EditedMediaItemSequence sequence = audio
                    ? EditedMediaItemSequence.withAudioAndVideoFrom(Collections.singletonList(item))
                    : EditedMediaItemSequence.withVideoFrom(Collections.singletonList(item));
                composition = new Composition.Builder(sequence)
                    .setHdrMode(Composition.HDR_MODE_TONE_MAP_HDR_TO_SDR_USING_OPEN_GL).build();
            } catch (RuntimeException error) {
                finish("decode");
                return;
            } finally {
                try {
                    probe.release();
                } catch (IOException | RuntimeException ignored) {
                    // The probe no longer owns any export work.
                }
            }
            encode();
        }

        private void encode() {
            try {
                output = VideoFiles.destination(".mp4");
                transformer = new Transformer.Builder(context).setLooper(queue.getLooper())
                    .setVideoMimeType(MimeTypes.VIDEO_H264).setAudioMimeType(MimeTypes.AUDIO_AAC)
                    .setEncoderFactory(new DefaultEncoderFactory.Builder(context)
                        .setRequestedVideoEncoderSettings(new VideoEncoderSettings.Builder().setBitrate(bitrate).build())
                        .setRequestedAudioEncoderSettings(new AudioEncoderSettings.Builder().setBitrate(80_000).build())
                        .build())
                    .addListener(this).build();
                transformer.start(composition, output.getAbsolutePath());
                queue.postDelayed(this, 200);
            } catch (IOException | RuntimeException error) {
                finish("unsupported");
            }
        }

        @Override
        public void run() {
            if (finished) return;
            if (output.length() > limit) {
                transformer.cancel();
                oversize();
                return;
            }
            if (transformer.getProgress(progress) == Transformer.PROGRESS_STATE_AVAILABLE) {
                results.progress(Math.min(0.99, progress.progress / 100.0), retry);
            }
            queue.postDelayed(this, 200);
        }

        @Override
        public void onCompleted(Composition value, ExportResult result) {
            if (finished) return;
            if (output.length() > limit) oversize();
            else finish(output.length() > 0 ? null : "failed");
        }

        @Override
        public void onError(Composition value, ExportResult result, ExportException error) {
            finish("decode");
        }

        private void oversize() {
            queue.removeCallbacks(this);
            output.delete();
            if (retry || bitrate <= 400_000) {
                finish("tooLarge");
                return;
            }
            retry = true;
            bitrate = Math.max(400_000, bitrate * 3 / 4);
            encode();
        }

        private void finish(String error) {
            if (finished) return;
            finished = true;
            queue.removeCallbacks(this);
            if (error != null && output != null) output.delete();
            results.finish(error == null ? output : null, error);
        }

        void release() {
            if (!finished && transformer != null) transformer.cancel();
            finish("failed");
            if (output != null) output.delete();
        }
    }
}
