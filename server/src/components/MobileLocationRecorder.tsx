import { createEffect, createSignal, onCleanup, onMount } from "solid-js";
import { api } from "#api/client.ts";
import { useUserProfile } from "#composeables/useUserProfile.ts";

const TARGET_KEY = "vektor:places:target";
const MIN_DISTANCE_M = 25;
const MAX_ACCURACY_M = 100;
const RETRY_MS = 30_000;
const MAX_PENDING = 2000;
const EARTH_RADIUS_M = 6_371_000;

type Target = { spaceId: string; documentId: string };
type Fix = { lat: number; lon: number; accuracy: number };
type Point = {
  ts: number;
  type: "position";
  fields: Record<string, number | null>;
};

function readTarget(): Target | null {
  if (typeof window === "undefined") return null;
  try {
    const stored = localStorage.getItem(TARGET_KEY);
    if (!stored) return null;
    const target = JSON.parse(stored) as Partial<Target>;
    if (typeof target.spaceId !== "string" || typeof target.documentId !== "string") {
      return null;
    }
    return { spaceId: target.spaceId, documentId: target.documentId };
  } catch {
    return null;
  }
}

function distanceMeters(a: Fix, b: Fix): number {
  const radians = Math.PI / 180;
  const dLat = (b.lat - a.lat) * radians;
  const dLon = (b.lon - a.lon) * radians;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * radians) * Math.cos(b.lat * radians) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

function isMeaningfulMove(last: Fix | null, next: Fix): boolean {
  if (next.accuracy > MAX_ACCURACY_M) return false;
  if (!last) return true;
  return (
    distanceMeters(last, next) > Math.max(MIN_DISTANCE_M, last.accuracy, next.accuracy)
  );
}

function finite(value: number | null): number | null {
  return value !== null && Number.isFinite(value) ? value : null;
}

export function MobileLocationRecorder() {
  const user = useUserProfile();
  const location = () =>
    typeof window === "undefined" ? undefined : window.vektorLocation;
  const [enabled, setEnabled] = createSignal(false);
  const [targetVersion, setTargetVersion] = createSignal(0);
  let watchId: number | null = null;
  let generation = 0;
  let target: Target | null = null;
  let series: string | null = null;
  let last: Fix | null = null;
  let pending: Point[] = [];
  let flushing = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  const seen = new Set<number>();

  const flush = async () => {
    if (flushing || !target || !series || pending.length === 0) return;
    flushing = true;
    if (retry !== null) {
      clearTimeout(retry);
      retry = null;
    }
    const batch = pending;
    pending = [];
    try {
      await api.apiPost(
        api.baseUrl,
        `/api/v1/spaces/${target.spaceId}/series/${encodeURIComponent(series)}/points`,
        { points: batch },
      );
    } catch {
      pending = [...batch, ...pending].slice(-MAX_PENDING);
      retry = setTimeout(() => void flush(), RETRY_MS);
    } finally {
      flushing = false;
    }
  };

  const record = (position: GeolocationPosition) => {
    const ts = Math.round(position.timestamp);
    if (seen.has(ts)) return;
    seen.add(ts);
    if (seen.size > 1000) seen.delete(seen.values().next().value as number);
    const { latitude, longitude, accuracy, altitude, speed, heading } = position.coords;
    const fix = { lat: latitude, lon: longitude, accuracy };
    if (!isMeaningfulMove(last, fix)) return;
    last = fix;
    pending = [
      ...pending,
      {
        ts,
        type: "position",
        fields: {
          ...fix,
          altitude: finite(altitude),
          speed: finite(speed),
          heading: finite(heading),
        },
      },
    ].slice(-MAX_PENDING);
    void flush();
  };

  const stop = () => {
    generation += 1;
    if (watchId !== null) location()?.clearWatch(watchId);
    watchId = null;
    series = null;
    target = null;
    last = null;
    pending = [];
    seen.clear();
    if (retry !== null) {
      clearTimeout(retry);
      retry = null;
    }
  };

  const start = async (userId: string) => {
    const next = readTarget();
    if (!next) {
      stop();
      return;
    }
    stop();
    const current = ++generation;
    target = next;
    series = `location:${userId}`;
    try {
      await api.apiPost(api.baseUrl, `/api/v1/spaces/${target.spaceId}/series`, {
        name: series,
        kind: "gps",
        documentId: target.documentId,
      });
    } catch {}
    try {
      const { latestPoint } = await api.series.get(target.spaceId, series);
      const fields = latestPoint?.fields;
      const lat = fields?.lat;
      const lon = fields?.lon;
      const accuracy = fields?.accuracy;
      if (
        typeof lat === "number" &&
        typeof lon === "number" &&
        typeof accuracy === "number"
      ) {
        last = { lat, lon, accuracy };
      }
    } catch {}
    if (current !== generation || !enabled()) return;
    watchId =
      location()?.watchPosition(record, undefined, { enableHighAccuracy: true }) ?? null;
  };

  onMount(() => {
    const ready = () => setEnabled(location()?.background ?? false);
    const changed = (event: Event) =>
      setEnabled(Boolean((event as CustomEvent<boolean>).detail));
    const changedTarget = () => setTargetVersion((version) => version + 1);
    ready();
    window.addEventListener("vektor-location-ready", ready);
    window.addEventListener("vektor-location-background", changed);
    window.addEventListener("vektor-places-target", changedTarget);
    onCleanup(() => {
      window.removeEventListener("vektor-location-ready", ready);
      window.removeEventListener("vektor-location-background", changed);
      window.removeEventListener("vektor-places-target", changedTarget);
    });
  });

  createEffect(() => {
    targetVersion();
    const profile = user();
    if (enabled() && profile) void start(profile.id);
    else stop();
  });

  onCleanup(stop);
  return null;
}
