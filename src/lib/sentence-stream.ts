/**
 * Incremental Japanese/multilingual sentence splitter for LLM SSE -> TTS pipelining.
 *
 * Emits complete sentences as soon as a sentence-ending delimiter (。！？!?)
 * or paragraph break arrives, while keeping trailing closing quotes/brackets
 * attached and filtering punctuation-only fragments from TTS.
 */

const SENTENCE_END_RE = /[。！？!?]/;
const TRAILING_ATTACH_RE = /[。！？!?」』）)"”’】》〕\]]/;
const HAS_SPEAKABLE_CONTENT_RE = /[\p{L}\p{N}]/u;

export function isSpeakableSentence(text: string): boolean {
  return HAS_SPEAKABLE_CONTENT_RE.test(text);
}

export class SentenceStreamSplitter {
  private buffer = "";
  private consumeLeadingClosers = false;

  /**
   * Append a new streamed text delta and return any newly completed speakable sentences.
   */
  push(delta: string): string[] {
    if (!delta) return [];
    this.buffer += delta;

    const emitted: string[] = [];

    if (this.consumeLeadingClosers) {
      let skip = 0;
      while (
        skip < this.buffer.length &&
        (TRAILING_ATTACH_RE.test(this.buffer[skip]) || /\s/.test(this.buffer[skip]))
      ) {
        skip += 1;
      }
      if (skip > 0) {
        this.buffer = this.buffer.slice(skip);
      }
      if (this.buffer.length > 0) {
        this.consumeLeadingClosers = false;
      }
    }

    let scanIndex = 0;

    while (scanIndex < this.buffer.length) {
      const ch = this.buffer[scanIndex];

      // Split on paragraph break ("\n\n") if we already have speakable content buffered.
      if (ch === "\n" && this.buffer[scanIndex + 1] === "\n") {
        let end = scanIndex + 2;
        while (end < this.buffer.length && this.buffer[end] === "\n") {
          end += 1;
        }
        const candidate = this.buffer.slice(0, scanIndex).trim();
        this.buffer = this.buffer.slice(end);
        scanIndex = 0;
        if (candidate && isSpeakableSentence(candidate)) {
          emitted.push(candidate);
          this.consumeLeadingClosers = this.buffer.length === 0;
        }
        continue;
      }

      if (SENTENCE_END_RE.test(ch)) {
        let end = scanIndex + 1;
        while (end < this.buffer.length && TRAILING_ATTACH_RE.test(this.buffer[end])) {
          end += 1;
        }
        const candidate = this.buffer.slice(0, end).trim();
        this.buffer = this.buffer.slice(end);
        scanIndex = 0;
        if (candidate && isSpeakableSentence(candidate)) {
          emitted.push(candidate);
          this.consumeLeadingClosers = this.buffer.length === 0;
        }
        continue;
      }

      scanIndex += 1;
    }

    return emitted;
  }

  /**
   * Flush any remaining buffered text at end of stream.
   */
  flush(): string[] {
    const remaining = this.buffer.trim();
    this.buffer = "";
    this.consumeLeadingClosers = false;
    if (!remaining || !isSpeakableSentence(remaining)) {
      return [];
    }
    return [remaining];
  }

  reset(): void {
    this.buffer = "";
    this.consumeLeadingClosers = false;
  }
}

/**
 * Split a complete text string into speakable sentences for pipelined TTS playback.
 */
export function splitSentencesForTTS(text: string): string[] {
  const splitter = new SentenceStreamSplitter();
  return [...splitter.push(text), ...splitter.flush()];
}
