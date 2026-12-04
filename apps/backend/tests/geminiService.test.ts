import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GeminiService } from '../src/services/gemini/geminiService';
import { GeminiSpeechStreamingService } from '../src/services/gemini/geminiSpeechStreamingService';

const mockInteractionsCreate = vi.fn();
const mockEmbedContent = vi.fn();
const mockLiveConnect = vi.fn();

vi.mock('@google/genai', () => {
  return {
    Modality: { TEXT: 'TEXT', AUDIO: 'AUDIO' },
    GoogleGenAI: vi.fn().mockImplementation(() => ({
      interactions: {
        create: mockInteractionsCreate,
      },
      models: {
        embedContent: mockEmbedContent,
      },
      live: {
        connect: mockLiveConnect,
      },
    })),
  };
});

describe('GeminiService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should report configured status accurately', () => {
    const unconfigured = new GeminiService({ apiKey: '' });
    expect(unconfigured.isConfigured()).toBe(false);
    expect(unconfigured.getStatus().configured).toBe(false);

    const configured = new GeminiService({ apiKey: 'test-gemini-key' });
    expect(configured.isConfigured()).toBe(true);
    expect(configured.getStatus().configured).toBe(true);
    expect(configured.getStatus().deployment).toContain('gemini-4-hydrogen');
    expect(configured.getStatus().deployment).toContain('gemini-3.5-flash-lite');
  });

  it('should analyze meeting transcript and fall back to gemini-3.5-flash-lite on 429', async () => {
    const service = new GeminiService({ apiKey: 'test-gemini-key' });

    const validAnalysis = {
      detectedQuestions: [],
      keyPoints: ['Switched backend to Gemini'],
      decisions: ['Use gemini-4-hydrogen with fallback'],
      actionItems: [{ task: 'Add GEMINI_API_KEY', owner: 'Agam', deadline: null }],
      topics: ['Migration'],
    };

    mockInteractionsCreate
      .mockRejectedValueOnce(Object.assign(new Error('429 RESOURCE_EXHAUSTED'), { status: 429 }))
      .mockResolvedValueOnce({ output_text: JSON.stringify(validAnalysis) });

    const result = await service.analyzeMeeting({ transcript: 'Let us switch to Gemini.' });
    expect(mockInteractionsCreate).toHaveBeenCalledTimes(2);
    expect(mockInteractionsCreate.mock.calls[0][0].model).toBe('gemini-4-hydrogen');
    expect(mockInteractionsCreate.mock.calls[1][0].model).toBe('gemini-3.5-flash-lite');
    expect(result.decisions).toEqual(['Use gemini-4-hydrogen with fallback']);
  });

  it('should generate embeddings using gemini-embedding-001', async () => {
    const service = new GeminiService({ apiKey: 'test-gemini-key' });
    mockEmbedContent.mockResolvedValueOnce({
      embeddings: [{ values: [0.1, 0.2, 0.3] }],
    });

    const res = await service.createEmbedding('Hello Gemini');
    expect(mockEmbedContent).toHaveBeenCalledWith({
      model: 'gemini-embedding-001',
      contents: 'Hello Gemini',
    });
    expect(res.embedding).toEqual([0.1, 0.2, 0.3]);
    expect(res.dimensions).toBe(3);
  });

  it('should transcribe audio using gemini-3.5-transcribe', async () => {
    const service = new GeminiService({ apiKey: 'test-gemini-key' });
    mockInteractionsCreate.mockResolvedValueOnce({
      output_text: 'Testing Gemini transcription.',
    });

    const res = await service.transcribeAudio(Buffer.from('fake-wav'), 'test.wav', 'audio/wav');
    expect(mockInteractionsCreate.mock.calls[0][0].model).toBe('gemini-3.5-transcribe');
    expect(res.fullText).toBe('Testing Gemini transcription.');
    expect(res.chunks).toHaveLength(1);
  });
});

describe('GeminiSpeechStreamingService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should connect to gemini-3.5-transcribe-live and forward audio and transcripts', async () => {
    const sendRealtimeInput = vi.fn();
    const close = vi.fn();
    let capturedCallbacks: any;

    mockLiveConnect.mockImplementationOnce(async (opts: any) => {
      capturedCallbacks = opts.callbacks;
      return { sendRealtimeInput, close };
    });

    const streamingService = new GeminiSpeechStreamingService('test-gemini-key');
    const onInterim = vi.fn();
    const onFinal = vi.fn();
    const onError = vi.fn();

    const session = await streamingService.startSession({ onInterim, onFinal, onError });
    expect(mockLiveConnect).toHaveBeenCalledTimes(1);
    expect(mockLiveConnect.mock.calls[0][0].model).toBe('gemini-3.5-transcribe-live');

    session.writeAudio(Buffer.from([1, 2, 3, 4]));
    expect(sendRealtimeInput).toHaveBeenCalledWith({
      audio: {
        data: Buffer.from([1, 2, 3, 4]).toString('base64'),
        mimeType: 'audio/pcm;rate=16000',
      },
    });

    capturedCallbacks.onmessage({
      serverContent: {
        interimInputTranscription: { text: 'Hel' },
        inputTranscription: { text: 'Hello world' },
      },
    });
    expect(onInterim).toHaveBeenCalledWith('Hel');
    expect(onFinal).toHaveBeenCalledWith('Hello world');

    await session.stop();
    expect(session.isActive()).toBe(false);
    expect(close).toHaveBeenCalled();
  });
});
