import { config } from "#config";
import { appLogger } from "#observability/logger.ts";
import { createLocalTranscriber } from "./local.ts";
import { createTsttTranscriber } from "./tstt.ts";
import { type Transcriber, TranscriberUnavailableError } from "./types.ts";

/**
 * Picks the transcription backend for this deployment.
 *
 * `VEKTOR_TRANSCRIBE_ENGINE` selects one explicitly; without it the engine that
 * is configured wins, and when both are, Parakeet is chosen because it handles
 * German and the other European languages the Parakeet model covers.
 *
 * Running both is supported: point the engine at one and the other stays
 * available to switch at any time by changing the variable.
 */
export function createTranscriber(): Transcriber {
  const env = config();
  const wanted = env.TRANSCRIBE_ENGINE?.trim().toLowerCase();
  const parakeet = createLocalTranscriber();
  const tstt = createTsttTranscriber();

  if (wanted === "tstt" || wanted === "parakeet") {
    const chosen = wanted === "tstt" ? tstt : parakeet;
    if (!chosen.available) {
      return {
        model: "none",
        available: false,
        async transcribe() {
          throw new TranscriberUnavailableError(
            `VEKTOR_TRANSCRIBE_ENGINE=${wanted} but that engine is not configured`,
          );
        },
      };
    }
    if (parakeet.available && tstt.available) {
      appLogger.info("[transcribe] engine selected", {
        engine: wanted,
        model: chosen.model,
      });
    }
    return chosen;
  }

  if (parakeet.available) return parakeet;
  if (tstt.available) return tstt;
  return parakeet;
}
