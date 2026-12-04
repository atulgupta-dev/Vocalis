import { env } from '../../config/env';
import { GeminiService } from './geminiService';
import { GeminiSpeechStreamingService } from './geminiSpeechStreamingService';

export * from './geminiService';
export * from './geminiSpeechStreamingService';

export const geminiService = new GeminiService({
  apiKey: env.GEMINI_API_KEY,
  modelChat: env.GEMINI_MODEL_CHAT,
  modelChatFallback: env.GEMINI_MODEL_CHAT_FALLBACK,
  modelTranscribe: env.GEMINI_MODEL_TRANSCRIBE,
  modelEmbedding: env.GEMINI_MODEL_EMBEDDING,
});

export const geminiSpeechStreamingService = new GeminiSpeechStreamingService(
  env.GEMINI_API_KEY,
  env.GEMINI_MODEL_LIVE_TRANSCRIBE
);
