package com.marsana.client.hud;

import net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientTickEvents;
import net.minecraft.client.Minecraft;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.phys.Vec3;

/**
 * Oyuncunun (bindigi bir arac varsa aracin) gercek hareket hizini olcer.
 * 1 blok = 1 metre kabul edilir: 1000 blok = 1 km.
 * Bir oyun tick'i 1/20 saniyedir; tick basina alinan yol x 20 = m/sn, x 3.6 = km/sa.
 */
public final class SpeedTracker {
    /** Son ~0.5 sn'nin ortalamasi; tek tick'lik titremeyi bastirir. */
    private static final int WINDOW = 10;
    private static final double TICKS_PER_SECOND = 20.0;
    /** Bir tick'te bundan fazla yer degisimi isinlanma/boyut degisimi sayilir, hiza katilmaz. */
    private static final double TELEPORT_THRESHOLD = 100.0;

    private static final double[] SAMPLES = new double[WINDOW];
    private static int sampleIndex;
    private static int sampleCount;
    private static Vec3 lastPos;
    private static Entity lastEntity;
    private static double kmh;

    private SpeedTracker() {}

    public static void register() {
        ClientTickEvents.END_CLIENT_TICK.register(SpeedTracker::onTick);
    }

    private static void onTick(Minecraft client) {
        if (client.player == null || client.level == null) {
            reset();
            return;
        }
        if (client.isPaused()) {
            return;
        }
        Entity tracked = client.player.getRootVehicle();
        Vec3 pos = tracked.position();
        if (lastPos == null || tracked != lastEntity) {
            lastPos = pos;
            lastEntity = tracked;
            return;
        }
        double blocksPerTick = pos.distanceTo(lastPos);
        lastPos = pos;
        if (blocksPerTick > TELEPORT_THRESHOLD) {
            return;
        }
        SAMPLES[sampleIndex] = blocksPerTick;
        sampleIndex = (sampleIndex + 1) % WINDOW;
        if (sampleCount < WINDOW) {
            sampleCount++;
        }
        double sum = 0;
        for (int i = 0; i < sampleCount; i++) {
            sum += SAMPLES[i];
        }
        double metersPerSecond = (sum / sampleCount) * TICKS_PER_SECOND;
        kmh = metersPerSecond * 3.6;
    }

    private static void reset() {
        lastPos = null;
        lastEntity = null;
        sampleIndex = 0;
        sampleCount = 0;
        kmh = 0;
    }

    /** Anlik hiz, km/sa (1 blok = 1 m). */
    public static double kmh() {
        return kmh;
    }
}
