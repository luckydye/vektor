import { createEffect, createSignal, onCleanup, onMount } from "solid-js";
import type { AIChatMessage } from "#api/client.ts";
import { useOptionalTranslation } from "#composeables/useTranslation.ts";
import {
  ANDROID_VOICE_ASSISTANT_CONTEXT,
  assistantSpeechText,
  consumeAssistantStart,
} from "#utils/androidAssistant.ts";
import {
  androidAssistant,
  type AndroidAssistant,
  type AndroidAssistantRecognition,
} from "#utils/nativeApp.ts";
import type { ChatSessionHandle } from "./useChatSession.ts";

export type AndroidAssistantPhase =
  | "idle"
  | "starting"
  | "listening"
  | "transcribing"
  | "thinking"
  | "speaking"
  | "error";

export interface AndroidAssistantState {
  phase: AndroidAssistantPhase;
  transcript?: string;
  message?: string;
}

const SPEAK_TIMEOUT_MS = 180_000;
const ROUTE_SETTLE_MS = 300;

function lastAssistantText(messages: readonly AIChatMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role === "assistant" && message.content.trim()) return message.content;
  }
  return "";
}

/**
 * One hands-free turn for the configured bot: start listening through the native audio route,
 * transcribe on the phone (offline), wait for the agent's reply and speak it back. Invocations
 * arrive from `AndroidAssistantLauncher` through `vektor-assistant-start`.
 */
export function useAndroidAssistantSession(options: {
  channelId: () => string | null;
  chat: () => ChatSessionHandle;
  readonlyReason?: () => string | undefined;
}) {
  const t = useOptionalTranslation();
  const [state, setState] = createSignal<AndroidAssistantState>({ phase: "idle" });
  /** The run whose utterance the phone is recognising, if any. */
  let listeningRun: number | null = null;
  let run = 0;
  let audioActive = false;
  let finishSpeaking: (() => void) | null = null;
  let speechTimeout: ReturnType<typeof setTimeout> | null = null;

  function clearSpeechWait() {
    if (speechTimeout !== null) {
      clearTimeout(speechTimeout);
      speechTimeout = null;
    }
    const resolve = finishSpeaking;
    finishSpeaking = null;
    resolve?.();
  }

  function stopAudio(bridge: AndroidAssistant) {
    if (!audioActive) return;
    audioActive = false;
    bridge.stopAudio();
  }

  function cancel() {
    const phase = state().phase;
    run += 1;
    const bridge = androidAssistant();
    if (bridge && listeningRun !== null) bridge.stopListening();
    listeningRun = null;
    if (bridge) {
      bridge.stopSpeaking();
      stopAudio(bridge);
    }
    clearSpeechWait();
    setState({ phase: "idle" });
    if (phase === "thinking") options.chat().cancelGeneration();
  }

  function speak(bridge: AndroidAssistant, text: string, runId: number): Promise<void> {
    if (run !== runId || !text) return Promise.resolve();
    clearSpeechWait();
    return new Promise<void>((resolve) => {
      finishSpeaking = resolve;
      speechTimeout = setTimeout(() => {
        if (finishSpeaking === resolve) {
          finishSpeaking = null;
          speechTimeout = null;
          resolve();
        }
      }, SPEAK_TIMEOUT_MS);
      bridge.speak(text);
    });
  }

  async function fail(runId: number, bridge: AndroidAssistant, message: string) {
    if (run !== runId) return;
    listeningRun = null;
    setState({ phase: "error", message });
    if (!audioActive) {
      bridge.startAudio();
      audioActive = true;
    }
    await speak(bridge, message, runId);
    if (run !== runId) return;
    stopAudio(bridge);
    setState({ phase: "idle" });
  }

  async function handleTranscript(
    runId: number,
    bridge: AndroidAssistant,
    transcript: string,
  ) {
    if (run !== runId) return;
    listeningRun = null;
    const chat = options.chat();
    const firstNewMessage = chat.messages.length;
    setState({ phase: "thinking", transcript });
    await chat.sendMessage({
      markdown: transcript,
      additionalContext: ANDROID_VOICE_ASSISTANT_CONTEXT,
    });
    if (run !== runId) return;
    const answer = assistantSpeechText(
      lastAssistantText(chat.messages.slice(firstNewMessage)),
    );
    if (!answer) {
      stopAudio(bridge);
      setState({ phase: "idle" });
      return;
    }
    setState({ phase: "speaking", transcript });
    await speak(bridge, answer, runId);
    if (run !== runId) return;
    stopAudio(bridge);
    setState({ phase: "idle" });
  }

  async function start() {
    const bridge = androidAssistant();
    const channelId = options.channelId();
    if (!bridge || !channelId) return;
    cancel();
    const runId = run;
    const blocked = options.readonlyReason?.();
    if (blocked) {
      void fail(runId, bridge, blocked);
      return;
    }
    bridge.startAudio();
    audioActive = true;
    setState({ phase: "starting" });
    // Give a Bluetooth SCO route a moment to connect before capture opens the microphone.
    await new Promise((resolve) => setTimeout(resolve, ROUTE_SETTLE_MS));
    if (run !== runId) return;
    listeningRun = runId;
    bridge.listen();
  }

  function handleRecognition(event: Event) {
    const runId = listeningRun;
    const bridge = androidAssistant();
    if (runId === null || run !== runId || !bridge) return;
    const recognition = (event as CustomEvent<AndroidAssistantRecognition>).detail;
    switch (recognition.state) {
      case "recording":
        setState((previous) => ({ ...previous, phase: "listening" }));
        return;
      case "partial":
        setState({ phase: "listening", transcript: recognition.text });
        return;
      case "transcribing":
        setState((previous) => ({ ...previous, phase: "transcribing" }));
        return;
      case "transcript":
        void handleTranscript(runId, bridge, recognition.text);
        return;
      case "empty":
        void fail(runId, bridge, t("Nothing was recognised."));
        return;
      case "error":
        void fail(runId, bridge, recognition.text);
        return;
    }
  }

  function maybeStart() {
    const channelId = options.channelId();
    if (!channelId || !androidAssistant()) return;
    if (consumeAssistantStart(channelId) !== channelId) return;
    void start();
  }

  function handleStart() {
    maybeStart();
  }

  function handleReady() {
    maybeStart();
  }

  function handleSpeaking(event: Event) {
    if ((event as CustomEvent<boolean>).detail) return;
    if (speechTimeout !== null) {
      clearTimeout(speechTimeout);
      speechTimeout = null;
    }
    const resolve = finishSpeaking;
    finishSpeaking = null;
    resolve?.();
  }

  onMount(() => {
    window.addEventListener("vektor-assistant-start", handleStart);
    window.addEventListener("vektor-assistant-ready", handleReady);
    window.addEventListener("vektor-assistant-speaking", handleSpeaking);
    window.addEventListener("vektor-assistant-recognition", handleRecognition);
    maybeStart();
    onCleanup(() => {
      window.removeEventListener("vektor-assistant-start", handleStart);
      window.removeEventListener("vektor-assistant-ready", handleReady);
      window.removeEventListener("vektor-assistant-speaking", handleSpeaking);
      window.removeEventListener("vektor-assistant-recognition", handleRecognition);
      cancel();
    });
  });

  let previousChannelId: string | null = null;
  createEffect(() => {
    const channelId = options.channelId();
    if (previousChannelId !== null && channelId !== previousChannelId) cancel();
    previousChannelId = channelId;
    maybeStart();
  });

  return { state, cancel };
}
