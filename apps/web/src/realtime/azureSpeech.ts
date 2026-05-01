/**
 * Live transcription via Azure AI Speech (speech-to-text) using the official
 * `microsoft-cognitiveservices-speech-sdk`.
 *
 * Reference:
 *   https://learn.microsoft.com/en-us/azure/ai-services/speech-service/speech-to-text
 *   https://learn.microsoft.com/en-us/azure/ai-services/speech-service/quickstarts/setup-platform?pivots=programming-language-javascript
 *   https://github.com/Azure-Samples/cognitive-services-speech-sdk
 *
 * Unlike the OpenAI Realtime path, we let the Speech SDK own the mic and
 * audio framing — it handles capture, resampling, chunking, and WebSocket
 * framing itself. The trade-off is that this transcriber doesn't share the
 * `streamPcm` plumbing; if we ever want to multiplex one mic into multiple
 * backends we'll switch to `AudioConfig.fromStreamInput(...)` with a
 * `PushAudioInputStream`.
 */

export interface AzureSpeechTranscriberOptions {
  /**
   * Endpoint URL of your Azure Speech / AI Foundry resource.
   *
   * Examples:
   * - `https://eastus.api.cognitive.microsoft.com/`
   * - `https://my-resource.cognitiveservices.azure.com/`
   *
   * The SDK accepts both the regional endpoint and a custom endpoint here.
   */
  endpoint: string;
  /** Subscription / resource key. */
  apiKey: string;
  /** BCP-47 language tag, e.g. `'en-US'`. Defaults to `'en-US'`. */
  language?: string;

  onOpen?: () => void;
  /** Final transcript for a committed audio segment. */
  onCompleted: (text: string) => void;
  /**
   * The current full partial text for the in-flight utterance. Replaces the
   * previous value on every call (i.e. cumulative, not delta). Empty string
   * when reset.
   */
  onPartial?: (text: string) => void;
  onError: (message: string) => void;
  onClose?: () => void;
}

export interface AzureSpeechTranscriber {
  /** Stop continuous recognition and release the underlying resources. */
  close(): Promise<void>;
}

export async function startAzureSpeechTranscriber(
  opts: AzureSpeechTranscriberOptions,
): Promise<AzureSpeechTranscriber> {
  // Lazy-load the SDK so it's only pulled in when the user actually picks
  // Azure Speech — keeps the initial bundle smaller for OpenAI users.
  const sdk = await import('microsoft-cognitiveservices-speech-sdk');

  let endpointUrl: URL;
  try {
    endpointUrl = new URL(opts.endpoint);
  } catch {
    throw new Error(
      `Invalid Azure Speech endpoint URL: "${opts.endpoint}". ` +
        `Expected something like https://<region>.api.cognitive.microsoft.com/.`,
    );
  }

  const speechConfig = sdk.SpeechConfig.fromEndpoint(endpointUrl, opts.apiKey);
  speechConfig.speechRecognitionLanguage = opts.language ?? 'en-US';

  const audioConfig = sdk.AudioConfig.fromDefaultMicrophoneInput();
  const recognizer = new sdk.SpeechRecognizer(speechConfig, audioConfig);

  let closed = false;

  recognizer.recognizing = (_s, e) => {
    // `e.result.text` is the cumulative partial for the current utterance.
    if (e.result.text) opts.onPartial?.(e.result.text);
  };

  recognizer.recognized = (_s, e) => {
    if (
      e.result.reason === sdk.ResultReason.RecognizedSpeech &&
      e.result.text
    ) {
      opts.onPartial?.('');
      opts.onCompleted(e.result.text);
    }
  };

  recognizer.canceled = (_s, e) => {
    if (e.reason === sdk.CancellationReason.Error) {
      opts.onError(
        e.errorDetails?.trim() || `Azure Speech canceled (code ${e.errorCode}).`,
      );
    }
    if (!closed) {
      closed = true;
      opts.onClose?.();
    }
  };

  recognizer.sessionStarted = () => opts.onOpen?.();
  recognizer.sessionStopped = () => {
    if (!closed) {
      closed = true;
      opts.onClose?.();
    }
  };

  await new Promise<void>((resolve, reject) => {
    recognizer.startContinuousRecognitionAsync(
      () => resolve(),
      (err) => reject(new Error(typeof err === 'string' ? err : String(err))),
    );
  });

  return {
    close() {
      return new Promise<void>((resolve) => {
        const finish = () => {
          try {
            recognizer.close();
          } catch {
            // ignore — already closed
          }
          if (!closed) {
            closed = true;
            opts.onClose?.();
          }
          resolve();
        };
        try {
          recognizer.stopContinuousRecognitionAsync(finish, finish);
        } catch {
          finish();
        }
      });
    },
  };
}
