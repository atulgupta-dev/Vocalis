import { GoogleGenAI } from '@google/genai';
import {
  IAzureOpenAIService,
  SummaryOptions,
  TranscriptionOptions,
  TranscriptionResult,
  MeetingAnalysisInput,
  EmbeddingResult,
} from '../azure/types';
import {
  MeetingSummary,
  ActionItem,
  DetectedQuestion,
  ServiceStatus,
  MeetingAnalysis,
} from '@meeting-assistant/shared-types';
import {
  MEETING_ANALYSIS_SYSTEM_PROMPT,
  buildMeetingAnalysisUserPrompt,
  meetingAnalysisSchema,
} from '../azure/prompts/meetingAnalysisPrompt';
import { AppError } from '../../middleware/errorHandler';
import { logger } from '../../utils/logger';

export interface GeminiServiceConfig {
  apiKey?: string;
  modelChat?: string;
  modelChatFallback?: string;
  modelTranscribe?: string;
  modelEmbedding?: string;
}

const MEETING_ANALYSIS_JSON_SCHEMA = {
  type: 'object',
  properties: {
    detectedQuestions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          context: { type: 'string' },
          suggestedAnswer: { type: 'string' },
          confidence: { type: 'number' },
        },
        required: ['question', 'context', 'suggestedAnswer', 'confidence'],
      },
    },
    keyPoints: { type: 'array', items: { type: 'string' } },
    decisions: { type: 'array', items: { type: 'string' } },
    actionItems: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          task: { type: 'string' },
          owner: { type: ['string', 'null'] },
          deadline: { type: ['string', 'null'] },
        },
        required: ['task', 'owner', 'deadline'],
      },
    },
    topics: { type: 'array', items: { type: 'string' } },
  },
  required: ['detectedQuestions', 'keyPoints', 'decisions', 'actionItems', 'topics'],
};

function isRateLimitOrUnavailableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: number; code?: number | string; name?: string; message?: string };
  if (
    e.status === 429 ||
    e.status === 503 ||
    e.code === 429 ||
    e.code === 503 ||
    e.code === 'RESOURCE_EXHAUSTED' ||
    e.code === 'UNAVAILABLE' ||
    e.name === 'TimeoutError' ||
    e.name === 'AbortError'
  ) {
    return true;
  }
  const msg = (e.message || '').toLowerCase();
  return (
    msg.includes('429') ||
    msg.includes('503') ||
    msg.includes('rate limit') ||
    msg.includes('resource_exhausted') ||
    msg.includes('unavailable') ||
    msg.includes('high demand') ||
    msg.includes('quota') ||
    msg.includes('timeout') ||
    msg.includes('aborted')
  );
}

function getHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { status?: number };
  return typeof e.status === 'number' ? e.status : undefined;
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    return trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  return trimmed;
}

function stripMarkdownFormatting(text: string): string {
  return text
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*[*•-]\s+/gm, '')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export class GeminiService implements IAzureOpenAIService {
  private readonly apiKey?: string;
  private readonly modelChat: string;
  private readonly modelChatFallback: string;
  private readonly modelTranscribe: string;
  private readonly modelEmbedding: string;
  private client: GoogleGenAI | null = null;

  constructor(config: GeminiServiceConfig) {
    this.apiKey = config.apiKey?.trim() || undefined;
    this.modelChat = config.modelChat || 'gemini-4-hydrogen';
    this.modelChatFallback = config.modelChatFallback || 'gemini-3.5-flash-lite';
    this.modelTranscribe = config.modelTranscribe || 'gemini-3.5-transcribe';
    this.modelEmbedding = config.modelEmbedding || 'gemini-embedding-001';

    if (this.apiKey) {
      this.client = new GoogleGenAI({ apiKey: this.apiKey, apiVersion: 'v1beta' });
    }
  }

  public isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  public getStatus(): ServiceStatus {
    const configured = this.isConfigured();
    return {
      configured,
      endpoint: configured ? 'https://generativelanguage.googleapis.com' : undefined,
      deployment: `Transcribe: ${this.modelTranscribe} | Chat: ${this.modelChat} (fallback: ${this.modelChatFallback}) | Embeddings: ${this.modelEmbedding}`,
      notes: configured
        ? 'Gemini API credentials configured'
        : 'Pending GEMINI_API_KEY configuration in .env',
    };
  }

  private ensureConfigured(): GoogleGenAI {
    if (!this.isConfigured() || !this.client) {
      throw new AppError(
        'Gemini API service is not configured. Set GEMINI_API_KEY in .env.',
        503,
        'GEMINI_NOT_CONFIGURED'
      );
    }
    return this.client;
  }

  private mapError(err: unknown, contextLabel: string): AppError {
    if (err instanceof AppError) return err;
    const status = getHttpStatus(err);
    const message = err instanceof Error ? err.message : String(err);

    if (status === 401 || status === 403) {
      return new AppError('Gemini API authentication failed. Verify GEMINI_API_KEY in .env', status, 'GEMINI_UNAUTHORIZED');
    }
    if (status === 404) {
      return new AppError(`Gemini model not found: ${message}`, 404, 'MODEL_NOT_FOUND');
    }
    if (isRateLimitOrUnavailableError(err)) {
      return new AppError('Gemini API is temporarily busy or rate-limited. Please retry shortly.', 429, 'RATE_LIMITED');
    }

    return new AppError(
      `${contextLabel} failed: ${message}`,
      status && status >= 400 && status < 600 ? (status >= 500 ? 502 : status) : 502,
      'GEMINI_API_ERROR'
    );
  }

  public async transcribeAudio(
    audioBuffer: Buffer,
    filename = 'meeting_audio.wav',
    mimeType = 'audio/wav',
    options?: TranscriptionOptions
  ): Promise<TranscriptionResult> {
    const client = this.ensureConfigured();
    const startTime = Date.now();

    const languageHint = options?.language ? ` Primary language hint: ${options.language}.` : '';
    const promptText = `Transcribe this meeting audio accurately. Preserve natural punctuation and code-switching (including English, Hindi, or Hinglish if spoken). Return only the transcript text without extra commentary.${languageHint}`;
    const audioBase64 = audioBuffer.toString('base64');

    const runWithModel = async (model: string) => {
      logger.info('Sending audio transcription request to Gemini', {
        model,
        fileSizeBytes: audioBuffer.byteLength,
        filename,
        mimeType,
        language: options?.language,
      }, 'GeminiTranscribe');

      return client.interactions.create({
        model,
        input: [
          {
            type: 'audio',
            data: audioBase64,
            mime_type: mimeType as 'audio/wav' | 'audio/mp3' | 'audio/mpeg' | 'audio/ogg' | 'audio/flac' | 'audio/aac',
          },
          {
            type: 'text',
            text: promptText,
          },
        ],
      });
    };

    try {
      let interaction;
      try {
        interaction = await runWithModel(this.modelTranscribe);
      } catch (primaryErr) {
        if (this.modelTranscribe !== this.modelChatFallback && isRateLimitOrUnavailableError(primaryErr)) {
          logger.warn('Primary transcription model rate-limited, falling back', {
            primaryModel: this.modelTranscribe,
            fallbackModel: this.modelChatFallback,
          }, 'GeminiTranscribe');
          interaction = await runWithModel(this.modelChatFallback);
        } else {
          throw primaryErr;
        }
      }

      const fullText = (interaction.output_text || '').trim();
      const durationMs = Date.now() - startTime;

      logger.info('Gemini audio transcription completed', {
        durationMs,
        textLength: fullText.length,
      }, 'GeminiTranscribe');

      return {
        fullText,
        chunks: fullText
          ? [
              {
                id: 'seg-0',
                timestamp: '00:00',
                text: fullText,
                isFinal: true,
              },
            ]
          : [],
        language: options?.language || 'auto',
      };
    } catch (err) {
      throw this.mapError(err, 'Gemini transcription');
    }
  }

  public async analyzeMeeting(params: MeetingAnalysisInput): Promise<MeetingAnalysis> {
    const client = this.ensureConfigured();
    const startTime = Date.now();
    const userPrompt = buildMeetingAnalysisUserPrompt(params);

    const runWithModel = async (model: string) => {
      logger.info('Sending meeting analysis request to Gemini', {
        model,
        transcriptLength: params.transcript.length,
      }, 'GeminiAI');

      return client.interactions.create({
        model,
        system_instruction: MEETING_ANALYSIS_SYSTEM_PROMPT,
        input: userPrompt,
        response_mime_type: 'application/json',
        response_format: MEETING_ANALYSIS_JSON_SCHEMA,
        generation_config: {
          temperature: 0.1,
          thinking_level: 'low',
        },
      });
    };

    try {
      let interaction;
      try {
        interaction = await runWithModel(this.modelChat);
      } catch (primaryErr) {
        if (this.modelChat !== this.modelChatFallback && isRateLimitOrUnavailableError(primaryErr)) {
          logger.warn('Primary chat model rate-limited, falling back', {
            primaryModel: this.modelChat,
            fallbackModel: this.modelChatFallback,
          }, 'GeminiAI');
          interaction = await runWithModel(this.modelChatFallback);
        } else {
          throw primaryErr;
        }
      }

      const rawContent = interaction.output_text;
      if (!rawContent) {
        throw new AppError('Gemini returned an empty response content', 502, 'EMPTY_AI_RESPONSE');
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(stripJsonFences(rawContent));
      } catch {
        logger.error('Failed to parse Gemini response as JSON', { rawContent }, 'GeminiAI');
        throw new AppError('AI returned malformed JSON response', 502, 'MALFORMED_AI_RESPONSE');
      }

      const validation = meetingAnalysisSchema.safeParse(parsedJson);
      if (!validation.success) {
        const issueSummary = validation.error.issues
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; ');
        logger.error('Gemini response failed schema validation', { issues: issueSummary }, 'GeminiAI');
        throw new AppError(
          `AI response failed schema validation: ${issueSummary}`,
          502,
          'INVALID_AI_SCHEMA'
        );
      }

      logger.info('Meeting analysis completed successfully', {
        durationMs: Date.now() - startTime,
        questionCount: validation.data.detectedQuestions.length,
        keyPointCount: validation.data.keyPoints.length,
        decisionCount: validation.data.decisions.length,
        actionItemCount: validation.data.actionItems.length,
      }, 'GeminiAI');

      return validation.data;
    } catch (err) {
      throw this.mapError(err, 'Gemini meeting analysis');
    }
  }

  public async createEmbedding(text: string): Promise<EmbeddingResult> {
    const client = this.ensureConfigured();

    const trimmedText = (text || '').trim();
    if (!trimmedText) {
      throw new AppError('Text must not be empty', 400, 'EMPTY_TEXT');
    }

    if (trimmedText.length > 32000) {
      throw new AppError(
        'Text exceeds maximum supported length (32,000 characters)',
        413,
        'TEXT_TOO_LARGE'
      );
    }

    const startTime = Date.now();
    logger.info('Sending embedding generation request to Gemini', {
      model: this.modelEmbedding,
      textLength: trimmedText.length,
    }, 'GeminiEmbedding');

    try {
      const response = await client.models.embedContent({
        model: this.modelEmbedding,
        contents: trimmedText,
      });

      const vector = response.embeddings?.[0]?.values;
      if (!Array.isArray(vector) || vector.length === 0) {
        logger.error('Gemini returned an invalid embedding vector', { response }, 'GeminiEmbedding');
        throw new AppError('Gemini returned an invalid embedding response', 502, 'INVALID_EMBEDDING_RESPONSE');
      }

      logger.info('Gemini embedding generated successfully', {
        durationMs: Date.now() - startTime,
        dimensions: vector.length,
        model: this.modelEmbedding,
      }, 'GeminiEmbedding');

      return {
        embedding: vector,
        dimensions: vector.length,
        deployment: this.modelEmbedding,
        model: this.modelEmbedding,
      };
    } catch (err) {
      throw this.mapError(err, 'Gemini embedding');
    }
  }

  public async generateSummary(
    transcript: string,
    options?: SummaryOptions
  ): Promise<MeetingSummary> {
    const analysis = await this.analyzeMeeting({ transcript });
    return {
      meetingId: 'meeting-current',
      title: options?.focusAreas ? `Meeting: ${options.focusAreas.join(', ')}` : 'Meeting Summary',
      executiveSummary: analysis.keyPoints.join(' '),
      keyDiscussionPoints: analysis.keyPoints,
      actionItems: analysis.actionItems.map((a, idx) => ({
        id: `act-${idx}`,
        description: a.task,
        assignee: a.owner || undefined,
        dueDate: a.deadline || undefined,
        priority: 'medium',
      })),
      questionsDetected: analysis.detectedQuestions.map((q, idx) => ({
        id: `q-${idx}`,
        question: q.question,
        suggestedAnswer: q.suggestedAnswer,
        timestamp: '00:00',
      })),
      generatedAt: new Date().toISOString(),
    };
  }

  public async detectQuestions(transcript: string): Promise<DetectedQuestion[]> {
    const analysis = await this.analyzeMeeting({ transcript });
    return analysis.detectedQuestions.map((q, idx) => ({
      id: `q-${idx}`,
      question: q.question,
      suggestedAnswer: q.suggestedAnswer,
      timestamp: '00:00',
    }));
  }

  public async extractActionItems(transcript: string): Promise<ActionItem[]> {
    const analysis = await this.analyzeMeeting({ transcript });
    return analysis.actionItems.map((a, idx) => ({
      id: `act-${idx}`,
      description: a.task,
      assignee: a.owner || undefined,
      dueDate: a.deadline || undefined,
      priority: 'medium',
    }));
  }

  public async queryAssistant(
    prompt: string,
    context?: { meetingId?: string; transcript?: string; memories?: string[] }
  ): Promise<string> {
    const client = this.ensureConfigured();
    const startTime = Date.now();

    const systemContent = `You are Vocalis, an AI Voice & Conversation Intelligence Assistant.
Answer directly, concisely, and naturally based on the conversation transcript and memories provided.
You understand all conversation styles, including informal chats, Hindi/Hinglish dialogue, and structured meetings.
CRITICAL FORMATTING RULE: Respond in clean, natural plain text only (1 to 3 concise sentences). Do NOT use Markdown formatting—no **bold**, no *bullets*, no # headings, and no backticks.`;

    let userContent = prompt;
    if (context?.transcript) {
      userContent = `Meeting Transcript & Context:\n${context.transcript}\n\nUser Question:\n${prompt}`;
    } else if (context?.memories && context.memories.length > 0) {
      userContent = `Relevant Indexed Meeting Memories & Agreements:\n${context.memories.join('\n---\n')}\n\nUser Question:\n${prompt}`;
    }

    const runWithModel = async (model: string, timeoutMs = 10000, minimalThinking = false) =>
      client.models.generateContent({
        model,
        contents: userContent,
        config: {
          systemInstruction: systemContent,
          temperature: 0.2,
          maxOutputTokens: 300,
          ...(minimalThinking ? { thinkingConfig: { thinkingLevel: 'MINIMAL' as any } } : {}),
          abortSignal: AbortSignal.timeout(timeoutMs),
        },
      });

    try {
      let response;
      const primaryQaModel = 'gemini-3.5-flash-lite';
      const fallbackQaModel = 'gemini-3.1-flash-lite';
      try {
        response = await runWithModel(primaryQaModel, 10000, true);
      } catch (primaryErr) {
        if (isRateLimitOrUnavailableError(primaryErr)) {
          logger.warn('Primary Q&A model busy/timed out, falling back', {
            primaryModel: primaryQaModel,
            fallbackModel: fallbackQaModel,
          }, 'GeminiAI');
          response = await runWithModel(fallbackQaModel, 12000, false);
        } else {
          throw primaryErr;
        }
      }

      const answer = stripMarkdownFormatting(response.text || '');
      logger.info('Gemini queryAssistant answered successfully', {
        durationMs: Date.now() - startTime,
        answerLength: answer.length,
      }, 'GeminiAI');

      return answer;
    } catch (err) {
      throw this.mapError(err, 'Gemini assistant query');
    }
  }
}
