package de.vektor.app;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RadialGradient;
import android.graphics.RectF;
import android.graphics.Shader;

import androidx.car.app.model.CarColor;
import androidx.car.app.model.CarIcon;
import androidx.core.graphics.drawable.IconCompat;

import java.util.HashMap;
import java.util.Map;

/**
 * Crisp Canvas-drawn icons and status artwork for Android Auto's {@link CarAssistantScreen}.
 * Cached per state so template refreshes allocate nothing.
 */
final class CarArtwork {
    private static final int ORB_SIZE = 256;
    private static final int ICON_SIZE = 64;

    private final Map<String, CarIcon> orbs = new HashMap<>();
    private CarIcon micIcon;
    private CarIcon stopIcon;
    private CarIcon sendIcon;
    private CarIcon clearIcon;

    CarIcon statusOrb(String phase) {
        String key = phase == null ? "idle" : phase;
        CarIcon cached = orbs.get(key);
        if (cached != null) return cached;
        CarIcon created = new CarIcon.Builder(IconCompat.createWithBitmap(drawOrb(key))).build();
        orbs.put(key, created);
        return created;
    }

    CarIcon micIcon() {
        if (micIcon == null) {
            micIcon = tintedActionIcon(drawMicGlyph());
        }
        return micIcon;
    }

    CarIcon stopIcon() {
        if (stopIcon == null) {
            stopIcon = tintedActionIcon(drawStopGlyph());
        }
        return stopIcon;
    }

    CarIcon sendIcon() {
        if (sendIcon == null) {
            sendIcon = tintedActionIcon(drawSendGlyph());
        }
        return sendIcon;
    }

    CarIcon clearIcon() {
        if (clearIcon == null) {
            clearIcon = tintedActionIcon(drawClearGlyph());
        }
        return clearIcon;
    }

    private static CarIcon tintedActionIcon(Bitmap bitmap) {
        return new CarIcon.Builder(IconCompat.createWithBitmap(bitmap))
                .setTint(CarColor.DEFAULT)
                .build();
    }

    private static Bitmap drawOrb(String phase) {
        Bitmap bmp = Bitmap.createBitmap(ORB_SIZE, ORB_SIZE, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        float cx = ORB_SIZE / 2f;
        float cy = ORB_SIZE / 2f;

        int accent;
        int core;
        switch (phase) {
            case "listening":
                accent = Color.parseColor("#3B82F6");
                core = Color.parseColor("#2563EB");
                break;
            case "transcribing":
            case "thinking":
                accent = Color.parseColor("#F59E0B");
                core = Color.parseColor("#D97706");
                break;
            case "speaking":
                accent = Color.parseColor("#10B981");
                core = Color.parseColor("#059669");
                break;
            case "error":
                accent = Color.parseColor("#EF4444");
                core = Color.parseColor("#DC2626");
                break;
            default:
                accent = Color.parseColor("#60A5FA");
                core = Color.parseColor("#27272A");
                break;
        }

        // Soft ambient radial glow
        Paint glow = new Paint(Paint.ANTI_ALIAS_FLAG);
        int glowAlpha = "idle".equals(phase) ? 55 : 120;
        glow.setShader(new RadialGradient(
                cx, cy, ORB_SIZE * 0.48f,
                new int[] {withAlpha(accent, glowAlpha), withAlpha(accent, 24), Color.TRANSPARENT},
                new float[] {0.25f, 0.68f, 1f},
                Shader.TileMode.CLAMP));
        c.drawCircle(cx, cy, ORB_SIZE * 0.48f, glow);

        // Concentric wave rings for active states
        if (!"idle".equals(phase)) {
            Paint ring = new Paint(Paint.ANTI_ALIAS_FLAG);
            ring.setStyle(Paint.Style.STROKE);
            ring.setStrokeWidth(3f);
            ring.setColor(withAlpha(accent, 95));
            c.drawCircle(cx, cy, ORB_SIZE * 0.36f, ring);
            ring.setColor(withAlpha(accent, 45));
            c.drawCircle(cx, cy, ORB_SIZE * 0.44f, ring);
        }

        // Inner circular disc
        Paint disc = new Paint(Paint.ANTI_ALIAS_FLAG);
        disc.setColor(core);
        c.drawCircle(cx, cy, ORB_SIZE * 0.27f, disc);

        Paint rim = new Paint(Paint.ANTI_ALIAS_FLAG);
        rim.setStyle(Paint.Style.STROKE);
        rim.setStrokeWidth(3f);
        rim.setColor(withAlpha(Color.WHITE, "idle".equals(phase) ? 45 : 70));
        c.drawCircle(cx, cy, ORB_SIZE * 0.27f, rim);

        // Foreground glyph
        Paint fg = new Paint(Paint.ANTI_ALIAS_FLAG);
        fg.setColor(Color.WHITE);
        fg.setStrokeCap(Paint.Cap.ROUND);
        fg.setStrokeJoin(Paint.Join.ROUND);

        switch (phase) {
            case "speaking":
                drawEqualizer(c, cx, cy, fg);
                break;
            case "thinking":
            case "transcribing":
                drawThinkingDots(c, cx, cy, fg);
                break;
            case "error":
                drawExclamation(c, cx, cy, fg);
                break;
            default:
                drawMicSymbol(c, cx, cy, 34f, fg);
                break;
        }

        return bmp;
    }

    private static void drawMicSymbol(Canvas c, float cx, float cy, float scale, Paint paint) {
        paint.setStyle(Paint.Style.FILL);
        float w = scale * 0.46f;
        float h = scale * 0.88f;
        float top = cy - scale * 0.62f;
        c.drawRoundRect(new RectF(cx - w / 2f, top, cx + w / 2f, top + h), w / 2f, w / 2f, paint);

        paint.setStyle(Paint.Style.STROKE);
        paint.setStrokeWidth(Math.max(4f, scale * 0.14f));
        float arcR = scale * 0.50f;
        float arcTop = cy - scale * 0.30f;
        c.drawArc(new RectF(cx - arcR, arcTop, cx + arcR, arcTop + arcR * 1.65f), 0f, 180f, false, paint);

        float stemTop = arcTop + arcR * 1.65f;
        float stemBottom = stemTop + scale * 0.28f;
        c.drawLine(cx, stemTop, cx, stemBottom, paint);
        c.drawLine(cx - scale * 0.30f, stemBottom, cx + scale * 0.30f, stemBottom, paint);
    }

    private static void drawEqualizer(Canvas c, float cx, float cy, Paint paint) {
        paint.setStyle(Paint.Style.FILL);
        float[] heights = {24f, 46f, 64f, 42f, 22f};
        float barW = 9f;
        float gap = 16f;
        float startX = cx - ((heights.length - 1) * gap) / 2f;
        for (int i = 0; i < heights.length; i++) {
            float x = startX + i * gap;
            float hh = heights[i] / 2f;
            c.drawRoundRect(new RectF(x - barW / 2f, cy - hh, x + barW / 2f, cy + hh), barW / 2f, barW / 2f, paint);
        }
    }

    private static void drawThinkingDots(Canvas c, float cx, float cy, Paint paint) {
        paint.setStyle(Paint.Style.FILL);
        float r = 9f;
        float gap = 28f;
        paint.setAlpha(170);
        c.drawCircle(cx - gap, cy, r, paint);
        paint.setAlpha(255);
        c.drawCircle(cx, cy, r * 1.15f, paint);
        paint.setAlpha(170);
        c.drawCircle(cx + gap, cy, r, paint);
        paint.setAlpha(255);
    }

    private static void drawExclamation(Canvas c, float cx, float cy, Paint paint) {
        paint.setStyle(Paint.Style.FILL);
        c.drawRoundRect(new RectF(cx - 5.5f, cy - 30f, cx + 5.5f, cy + 8f), 5.5f, 5.5f, paint);
        c.drawCircle(cx, cy + 24f, 6.5f, paint);
    }

    private static Bitmap drawMicGlyph() {
        Bitmap bmp = Bitmap.createBitmap(ICON_SIZE, ICON_SIZE, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        p.setColor(Color.WHITE);
        p.setStrokeCap(Paint.Cap.ROUND);
        drawMicSymbol(c, ICON_SIZE / 2f, ICON_SIZE / 2f, 22f, p);
        return bmp;
    }

    private static Bitmap drawStopGlyph() {
        Bitmap bmp = Bitmap.createBitmap(ICON_SIZE, ICON_SIZE, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        p.setColor(Color.WHITE);
        c.drawRoundRect(new RectF(17f, 17f, 47f, 47f), 6f, 6f, p);
        return bmp;
    }

    private static Bitmap drawSendGlyph() {
        Bitmap bmp = Bitmap.createBitmap(ICON_SIZE, ICON_SIZE, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        p.setColor(Color.WHITE);
        p.setStyle(Paint.Style.FILL);
        Path path = new Path();
        path.moveTo(14f, 14f);
        path.lineTo(52f, 32f);
        path.lineTo(14f, 50f);
        path.lineTo(22f, 32f);
        path.close();
        c.drawPath(path, p);
        return bmp;
    }

    private static Bitmap drawClearGlyph() {
        Bitmap bmp = Bitmap.createBitmap(ICON_SIZE, ICON_SIZE, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        p.setColor(Color.WHITE);
        p.setStyle(Paint.Style.STROKE);
        p.setStrokeWidth(5f);
        p.setStrokeCap(Paint.Cap.ROUND);
        c.drawLine(18f, 18f, 46f, 46f, p);
        c.drawLine(46f, 18f, 18f, 46f, p);
        return bmp;
    }

    private static int withAlpha(int color, int alpha) {
        return Color.argb(alpha, Color.red(color), Color.green(color), Color.blue(color));
    }
}
