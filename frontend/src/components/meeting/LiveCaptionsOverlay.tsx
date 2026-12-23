"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useDataChannel } from "@livekit/components-react";
import { Captions, CaptionsOff, Globe } from "lucide-react";

type CaptionEntry = {
  id: string;
  speakerIdentity: string;
  speakerName: string;
  text: string;
  isFinal: boolean;
  timestamp: number;
};

type BrowserSpeechResult = {
  isFinal: boolean;
  0: { transcript: string };
};

type BrowserSpeechEvent = {
  resultIndex: number;
  results: ArrayLike<BrowserSpeechResult>;
};

type BrowserSpeechInstance = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: BrowserSpeechEvent) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};

type WindowWithSpeech = Window & {
  SpeechRecognition?: new () => BrowserSpeechInstance;
  webkitSpeechRecognition?: new () => BrowserSpeechInstance;
};

export default function LiveCaptionsController({
  enabled,
  onToggle,
  participantIdentity,
  participantName,
  isMicEnabled,
}: {
  enabled: boolean;
  onToggle: () => void;
  participantIdentity: string;
  participantName: string;
  isMicEnabled: boolean;
}) {
  const [language, setLanguage] = useState("en-US");
  const [captions, setCaptions] = useState<CaptionEntry[]>([]);
  const [speechSupported] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    const w = window as WindowWithSpeech;
    return Boolean(w.SpeechRecognition || w.webkitSpeechRecognition);
  });

  const pushCaption = useCallback((entry: CaptionEntry) => {
    setCaptions((prev) => {
      const idx = prev.findIndex((c) => c.id === entry.id);
      if (idx !== -1) {
        const next = [...prev];
        next[idx] = entry;
        return next.slice(-4);
      }
      return [...prev.slice(-3), entry];
    });
  }, []);

  const handleCaptionMessage = useCallback(
    (msg: { payload: Uint8Array }) => {
      try {
        const payload = JSON.parse(new TextDecoder().decode(msg.payload)) as CaptionEntry;
        if (payload.text) {
          pushCaption(payload);
        }
      } catch {
        // Ignore malformed packets
      }
    },
    [pushCaption]
  );

  const { send: sendCaption } = useDataChannel("live_captions", handleCaptionMessage);
  const sendCaptionRef = useRef(sendCaption);
  useEffect(() => {
    sendCaptionRef.current = sendCaption;
  }, [sendCaption]);

  useEffect(() => {
    if (!enabled || !isMicEnabled || !speechSupported) return;

    const w = window as WindowWithSpeech;
    const RecognitionCtor = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!RecognitionCtor) return;

    const recognition = new RecognitionCtor();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = language;

    let stopped = false;
    let utteranceKey = `${participantIdentity}-${Date.now()}`;

    recognition.onresult = (event) => {
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        const transcript = (result?.[0]?.transcript || "").trim();
        if (!transcript) continue;
        const entry: CaptionEntry = {
          id: utteranceKey,
          speakerIdentity: participantIdentity,
          speakerName: participantName,
          text: transcript,
          isFinal: result.isFinal,
          timestamp: Date.now(),
        };
        pushCaption(entry);
        const bytes = new TextEncoder().encode(JSON.stringify(entry));
        void sendCaptionRef.current(bytes, { reliable: result.isFinal }).catch(() => {});
        if (result.isFinal) {
          utteranceKey = `${participantIdentity}-${Date.now()}`;
        }
      }
    };

    recognition.onend = () => {
      if (!stopped) {
        try {
          recognition.start();
        } catch {
          // Ignore rapid restart conflicts
        }
      }
    };

    recognition.onerror = () => {
      // Keep receiver captions active even if mic recognition errors
    };

    try {
      recognition.start();
    } catch {
      // Ignore duplicate starts
    }

    return () => {
      stopped = true;
      try {
        recognition.stop();
      } catch {
        // Ignore
      }
    };
  }, [
    enabled,
    isMicEnabled,
    language,
    participantIdentity,
    participantName,
    pushCaption,
    speechSupported,
  ]);

  if (!enabled) return null;

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-20 z-30 flex flex-col items-center px-4">
      <div className="pointer-events-auto mb-1.5 flex items-center gap-2 rounded-full border border-white/10 bg-[#111827]/95 px-3 py-1 text-[11px] text-gray-300 shadow-lg backdrop-blur">
        <Captions size={13} className="text-indigo-400" />
        <span>Live Captions</span>
        <Globe size={12} className="text-gray-400" />
        <select
          aria-label="Caption language"
          value={language}
          onChange={(e) => setLanguage(e.target.value)}
          className="bg-transparent text-[11px] text-white outline-none"
        >
          <option value="en-US" className="bg-[#111827]">
            English (US)
          </option>
          <option value="en-GB" className="bg-[#111827]">
            English (UK)
          </option>
          <option value="hi-IN" className="bg-[#111827]">
            Hindi
          </option>
          <option value="es-ES" className="bg-[#111827]">
            Spanish
          </option>
          <option value="fr-FR" className="bg-[#111827]">
            French
          </option>
        </select>
        {!speechSupported && (
          <span className="text-[10px] text-amber-300">
            (Viewing peer captions; mic captioning requires Chromium Web Speech API)
          </span>
        )}
        <button
          type="button"
          onClick={onToggle}
          className="ml-1 text-gray-400 hover:text-white"
          aria-label="Hide captions"
        >
          <CaptionsOff size={12} />
        </button>
      </div>

      {captions.length > 0 && (
        <div className="w-full max-w-2xl space-y-1 rounded-2xl border border-white/10 bg-slate-950/85 px-4 py-2.5 text-center shadow-2xl backdrop-blur">
          {captions.slice(-2).map((cap) => (
            <p
              key={`${cap.id}-${cap.speakerIdentity}`}
              className={`text-sm leading-snug ${
                cap.isFinal ? "text-white" : "italic text-gray-300"
              }`}
            >
              <span className="mr-1.5 font-semibold text-indigo-300">
                {cap.speakerName}:
              </span>
              {cap.text}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
