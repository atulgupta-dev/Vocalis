import { GoogleGenAI, Modality, LiveServerMessage } from '@google/genai';
import { ServiceStatus } from '@meeting-assistant/shared-types';
import { env } from '../../config/env';
import { AppError } from '../../middleware/errorHandler';
import { logger } from '../../utils/logger';
import {
  ISpeechStreamingService,
  ISpeechStreamingSession,
  SpeechStreamingCallbacks,
} from '../azure/speechStreamingService';

export class GeminiSpeechStreamingService implements ISpeechStreamingService {
  private readonly apiKey?: string;
  private readonly model: string;

  constructor(apiKey?: string, model?: string) {
    this.apiKey = apiKey !== undefined ? (apiKey.trim() || undefined) : (env.GEMINI_API_KEY?.trim() || undefined);
    this.model = model || env.GEMINI_MODEL_LIVE_TRANSCRIBE || 'gemini-3.5-transcribe-live';
  }

  public isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  public getStatus(): ServiceStatus {
    const configured = this.isConfigured();
    return {
      configured,
      endpoint: configured ? 'wss://generativelanguage.googleapis.com' : undefined,
      deployment: this.model,
      notes: configured
        ? 'Gemini Live streaming transcription configured'
        : 'Pending GEMINI_API_KEY configuration in .env',
    };
  }

  public async startSession(
    callbacks: SpeechStreamingCallbacks,
    language = 'en-US'
  ): Promise<ISpeechStreamingSession> {
    if (!this.isConfigured() || !this.apiKey) {
      throw new AppError(
        'Gemini Live speech streaming is not configured. Verify GEMINI_API_KEY in .env.',
        503,
        'GEMINI_SPEECH_NOT_CONFIGURED'
      );
    }

    logger.info('Initializing Gemini Live streaming transcription session', {
      model: this.model,
      language,
    }, 'GeminiLiveStreaming');

    const ai = new GoogleGenAI({ apiKey: this.apiKey, apiVersion: 'v1beta' });
    let active = true;

    const liveSession = await ai.live.connect({
      model: this.model,
      config: {
        responseModalities: [Modality.TEXT],
        inputAudioTranscription: {},
      },
      callbacks: {
        onopen: () => {
          logger.info('Gemini Live WebSocket connected', { model: this.model }, 'GeminiLiveStreaming');
        },
        onmessage: (msg: LiveServerMessage) => {
          if (!active) return;
          const interimText = msg.serverContent?.interimInputTranscription?.text?.trim();
          if (interimText) {
            callbacks.onInterim(interimText);
          }
          const finalText = msg.serverContent?.inputTranscription?.text?.trim();
          if (finalText) {
            logger.info('Gemini Live recognized speech segment', {
              textLength: finalText.length,
            }, 'GeminiLiveStreaming');
            callbacks.onFinal(finalText);
          }
        },
        onerror: (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          logger.error('Gemini Live stream error', { errorMessage: message }, 'GeminiLiveStreaming');
          callbacks.onError(new AppError(`Gemini Live error: ${message}`, 502, 'GEMINI_LIVE_ERROR'));
        },
        onclose: () => {
          logger.info('Gemini Live session closed', {}, 'GeminiLiveStreaming');
          active = false;
          callbacks.onClose?.();
        },
      },
    });

    const session: ISpeechStreamingSession = {
      writeAudio: (buffer: Buffer) => {
        if (!active) return;
        try {
          liveSession.sendRealtimeInput({
            audio: {
              data: buffer.toString('base64'),
              mimeType: 'audio/pcm;rate=16000',
            },
          });
        } catch (err) {
          logger.warn('Failed to send audio chunk to Gemini Live', { error: err }, 'GeminiLiveStreaming');
        }
      },
      stop: async () => {
        if (!active) return;
        active = false;
        try {
          liveSession.sendRealtimeInput({ audioStreamEnd: true });
        } catch {
          // ignore if already closing
        }
        try {
          liveSession.close();
        } catch {
          // ignore close errors
        }
      },
      isActive: () => active,
    };

    return session;
  }
}
