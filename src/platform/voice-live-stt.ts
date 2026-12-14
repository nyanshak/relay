const script = `
import base64, contextlib, inspect, json, sys, time
import mlx.core as mx
import numpy as np
from mlx_audio.stt import load

def emit(kind, text=None):
    print(json.dumps({"id": active, "kind": kind, "text": text}), file=sys.__stdout__, flush=True)

def build_call_options(model, gen_options):
    opts = dict(gen_options)
    try:
        params = inspect.signature(model.generate).parameters
        if "max_tokens" not in opts and "max_tokens" in params:
            opts["max_tokens"] = 512
    except (TypeError, ValueError):
        pass
    return opts

def create_native_session(model, model_type, gen_options):
    if model_type == "nemotron_asr":
        kwargs = {}
        lang = gen_options.get("language")
        if isinstance(lang, str) and lang:
            kwargs["language"] = lang
        att_ctx = gen_options.get("att_context_size")
        delay_ms = gen_options.get("transcription_delay_ms")
        custom_ctx = None
        if isinstance(att_ctx, list) and len(att_ctx) == 2:
            custom_ctx = [int(att_ctx[0]), int(att_ctx[1])]
        elif isinstance(delay_ms, (int, float)) and delay_ms > 0:
            delay_int = int(delay_ms)
            native_delays = {
                (right + 1) * 80: [left, right]
                for left, right in getattr(model.encoder_config, "att_context_size", [])
            }
            if delay_int in native_delays:
                kwargs["transcription_delay_ms"] = delay_int
            else:
                default_left = int(getattr(model, "default_att_context_size", [56, 13])[0])
                right = max(0, round(delay_int / 80.0) - 1)
                custom_ctx = [default_left, right]
        session = model.create_streaming_session(**kwargs)
        if custom_ctx is not None:
            session.att_context_size = custom_ctx
            session.reset()
        return session
    if model_type == "voxtral_realtime":
        kwargs = {}
        delay_ms = gen_options.get("transcription_delay_ms")
        if isinstance(delay_ms, (int, float)) and delay_ms > 0:
            kwargs["transcription_delay_ms"] = int(delay_ms)
        return model.create_streaming_session(**kwargs)
    return model.create_streaming_session()

with contextlib.redirect_stdout(sys.stderr):
    model = load(sys.argv[1], strict=True)
    gen_options = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    model_type = sys.argv[3] if len(sys.argv) > 3 else ""
    native_streaming = hasattr(model, "create_streaming_session")
    whisper_streaming = (
        not native_streaming
        and model_type == "whisper"
        and getattr(model, "alignment_heads", None) is not None
    )
    if whisper_streaming:
        from mlx_audio.stt.models.whisper.audio import log_mel_spectrogram
        from mlx_audio.stt.models.whisper.streaming import StreamingConfig, StreamingDecoder
        from mlx_audio.stt.utils import merge_hotwords
    call_options = {} if (native_streaming or whisper_streaming) else build_call_options(model, gen_options)

    active = None
    session = None
    whisper_decoder = None
    chunks = []
    total_samples = 0
    pending_samples = 0
    last_decoded_samples = 0
    last_decode_at = 0.0
    min_interval = 0.5
    text = ""

    def reset_utterance():
        global session, whisper_decoder, chunks, total_samples, pending_samples, last_decoded_samples, last_decode_at, min_interval, text
        session = None
        whisper_decoder = None
        chunks = []
        total_samples = 0
        pending_samples = 0
        last_decoded_samples = 0
        last_decode_at = 0.0
        min_interval = 0.55 if whisper_streaming else 0.5
        text = ""

    def ensure_whisper_decoder(sample_chunk):
        global whisper_decoder
        if whisper_decoder is not None:
            return whisper_decoder
        lang = gen_options.get("language")
        if not lang or lang == "auto":
            probe = sample_chunk[:16000]
            mel_probe = log_mel_spectrogram(probe, n_mels=model.dims.n_mels)
            lang = model._detect_language(mel_probe)
        frame_threshold = int(gen_options.get("frame_threshold") or 25)
        dec = StreamingDecoder(
            model,
            StreamingConfig(frame_threshold=frame_threshold, min_chunk_duration=0.5),
            language=lang,
            task="transcribe",
        )
        merged = merge_hotwords(gen_options.get("initial_prompt"), gen_options.get("hotwords"))
        if merged:
            prompt_tokens = dec.tokenizer.encode(" " + merged.strip())[-224:]
            dec._sot_sequence = (dec.tokenizer.sot_prev, *prompt_tokens, *dec._sot_sequence)
            dec._sample_begin = len(dec._sot_sequence)
        whisper_decoder = dec
        return whisper_decoder

    for line in sys.stdin:
        msg = json.loads(line)
        kind = msg["kind"]
        if kind == "begin":
            reset_utterance()
            active = msg["id"]
            if native_streaming:
                session = create_native_session(model, model_type, gen_options)
                if session.input_sample_rate != 16000:
                    raise ValueError("Expected a 16 kHz streaming recognizer")
        elif active is None or active != msg["id"]:
            continue
        elif kind == "cancel":
            reset_utterance()
            active = None
        elif kind == "audio":
            pcm = np.frombuffer(base64.b64decode(msg["pcm"]), dtype="<i2").astype(np.float32) / 32768.0
            if native_streaming:
                if session is not None and not session.done:
                    session.feed(pcm)
                    deltas = session.step(max_decode_tokens=32)
                    if deltas:
                        text += "".join(deltas)
                        emit("partial", text)
                emit("ack", msg["bytes"])
            elif whisper_streaming:
                chunks.append(pcm)
                total_samples += pcm.size
                pending_samples += pcm.size
                emit("ack", msg["bytes"])
                now = time.monotonic()
                ready_for_first = whisper_decoder is not None or total_samples >= 12800
                if ready_for_first and pending_samples >= 9600 and (now - last_decode_at) >= min_interval:
                    chunk = np.concatenate(chunks)
                    chunks = []
                    pending_samples = 0
                    t0 = time.monotonic()
                    dec = ensure_whisper_decoder(chunk)
                    mel = log_mel_spectrogram(chunk, n_mels=model.dims.n_mels)
                    res = dec.decode_chunk(mel, is_last=False)
                    dt = time.monotonic() - t0
                    last_decode_at = time.monotonic()
                    min_interval = max(0.55, dt * 1.15)
                    if res.text:
                        text += res.text
                        emit("partial", text.strip())
            else:
                chunks.append(pcm)
                total_samples += pcm.size
                emit("ack", msg["bytes"])
                now = time.monotonic()
                if (
                    total_samples >= 8000
                    and (total_samples - last_decoded_samples) >= 8000
                    and (now - last_decode_at) >= min_interval
                ):
                    audio = mx.array(np.concatenate(chunks))
                    t0 = time.monotonic()
                    result = model.generate(audio, **call_options)
                    dt = time.monotonic() - t0
                    last_decode_at = time.monotonic()
                    last_decoded_samples = total_samples
                    min_interval = max(0.5, dt * 1.25)
                    candidate = (getattr(result, "text", "") or "").strip()
                    if candidate and candidate != text:
                        text = candidate
                        emit("partial", text)
        elif kind == "end":
            if native_streaming:
                if session is not None and not session.done:
                    session.close()
                    for _ in range(512):
                        if session.done:
                            break
                        text += "".join(session.step(max_decode_tokens=32))
                    if not session.done:
                        raise ValueError("Streaming recognizer did not finalize")
                emit("final", text)
            elif whisper_streaming:
                tail_pcm = np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.float32)
                if tail_pcm.size > 0 or whisper_decoder is not None:
                    dec = ensure_whisper_decoder(tail_pcm)
                    mel = (
                        log_mel_spectrogram(tail_pcm, n_mels=model.dims.n_mels)
                        if tail_pcm.size > 0
                        else mx.zeros((0, model.dims.n_mels))
                    )
                    res = dec.decode_chunk(mel, is_last=True)
                    if res.text:
                        text += res.text
                emit("final", text.strip())
            else:
                if total_samples > 0 and (total_samples > last_decoded_samples or not text):
                    audio = mx.array(np.concatenate(chunks))
                    result = model.generate(audio, **call_options)
                    text = (getattr(result, "text", "") or "").strip()
                emit("final", text)
            reset_utterance()
            active = None
`;

export interface LiveRecognition {
  feed(pcm: Buffer): void;
  readonly result: Promise<string | undefined>;
  finish(): void;
  cancel(): void;
}

export interface LiveRecognitionOptions {
  readonly modelType?: string;
  readonly sessionOptions?: Readonly<Record<string, unknown>>;
}

/** Keep the decoder loaded, isolating utterance state across native, AlignAtt, and warm incremental streaming. */
export function startLiveRecognition(
  python: string,
  directory: string,
  signal: AbortSignal,
  options?: LiveRecognitionOptions,
) {
  const child = Bun.spawn(
    [python, "-I", "-c", script, directory, JSON.stringify(options?.sessionOptions ?? {}), options?.modelType ?? ""],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      signal,
    },
  );
  type Turn = { id: number; partial(text: string): void; settle(text?: string): void };
  let turn: Turn | undefined;
  let sequence = 0;
  let failed = false;
  let queuedBytes = 0;
  function fail() {
    if (failed) return;
    failed = true;
    turn?.settle();
    child.kill();
  }
  function send(id: number, kind: string, pcm?: Buffer) {
    if (failed || signal.aborted) return;
    try {
      // Bound buffered audio even if new utterances repeatedly preempt a slow worker.
      queuedBytes += pcm?.length ?? 0;
      if (queuedBytes > 512 * 1024) {
        fail();
        return;
      }
      const line = `${JSON.stringify({ id, kind, pcm: pcm?.toString("base64"), bytes: pcm?.length })}\n`;
      void Promise.resolve(child.stdin.write(line)).catch(fail);
      void Promise.resolve(child.stdin.flush()).catch(fail);
    } catch {
      fail();
    }
  }
  const exited = (async () => {
    try {
      let tail = "";
      for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
        tail += chunk;
        let newline: number;
        while ((newline = tail.indexOf("\n")) >= 0) {
          const line = tail.slice(0, newline);
          tail = tail.slice(newline + 1);
          const message: { id?: number; kind?: string; text?: unknown } = JSON.parse(line);
          if (message.kind === "ack" && typeof message.text === "number") {
            queuedBytes -= message.text;
            continue;
          }
          if (!turn || message.id !== turn.id || typeof message.text !== "string") continue;
          if (message.kind === "partial") turn.partial(message.text);
          else if (message.kind === "final") turn.settle(message.text);
        }
      }
    } catch {
      child.kill();
    } finally {
      failed = true;
      turn?.settle();
      await child.exited;
    }
  })();

  return {
    exited,
    begin(partial: (text: string) => void): LiveRecognition | undefined {
      if (failed || signal.aborted) return;
      turn?.settle();
      const id = ++sequence;
      const completed = Promise.withResolvers<string | undefined>();
      let frames: Buffer[] = [];
      let bytes = 0;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const flush = () => {
        if (!bytes) return;
        const pcm = Buffer.concat(frames, bytes);
        frames = [];
        bytes = 0;
        send(id, "audio", pcm);
      };
      const active: Turn = {
        id,
        partial,
        settle(text) {
          if (turn !== active) return;
          turn = undefined;
          clearTimeout(timeout);
          completed.resolve(text);
        },
      };
      turn = active;
      send(id, "begin");
      return {
        result: completed.promise,
        feed(pcm) {
          if (turn !== active || timeout) return;
          frames.push(pcm);
          bytes += pcm.length;
          if (bytes >= 5120) flush();
        },
        finish() {
          if (turn === active && !timeout) {
            timeout = setTimeout(() => {
              // Fall back to clip recognition if this worker cannot keep up.
              fail();
            }, 8_000);
            flush();
            send(id, "end");
          }
        },
        cancel() {
          if (turn !== active) return;
          send(id, "cancel");
          active.settle();
        },
      };
    },
  };
}
