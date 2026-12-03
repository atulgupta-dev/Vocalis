import { geminiService, geminiSpeechStreamingService } from '../gemini';

export * from './types';
export * from './openAiService';
export * from './speechService';
export * from './speechStreamingService';

// Primary AI & Speech singletons backed by Gemini API
export const azureOpenAIService = geminiService;
export const azureSpeechService = geminiSpeechStreamingService;
