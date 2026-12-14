const script = `
import base64, contextlib, json, sys
import numpy as np
from mlx_audio.stt import load

def emit(kind, text=None):
    print(json.dumps({"id": active, "kind": kind, "text": text}), file=sys.__stdout__, flush=True)

with contextlib.redirect_stdout(sys.stderr):
    model = load(sys.argv[1])
    active = None
    session = None
    text = ""
    for line in sys.stdin:
        msg = json.loads(line)
        kind = msg["kind"]
        if kind == "begin":
            active = msg["id"]
            session = model.create_streaming_session()
            if session.input_sample_rate != 16000:
                raise ValueError("Expected a 16 kHz streaming recognizer")
            text = ""
        elif session is None or active != msg["id"]:
            continue
        elif kind == "cancel":
            session = None
        elif kind == "audio":
            if not session.done:
                pcm = np.frombuffer(base64.b64decode(msg["pcm"]), dtype="<i2").astype(np.float32) / 32768.0
                session.feed(pcm)
                deltas = session.step(max_decode_tokens=32)
                if deltas:
                    text += "".join(deltas)
                    emit("partial", text)
            emit("ack", msg["bytes"])
        elif kind == "end":
            if not session.done:
                session.close()
                for _ in range(512):
                    if session.done:
                        break
                    text += "".join(session.step(max_decode_tokens=32))
                if not session.done:
                    raise ValueError("Streaming recognizer did not finalize")
            emit("final", text)
            session = None
`;

export interface LiveRecognition {
  feed(pcm: Buffer): void;
  readonly result: Promise<string | undefined>;
  finish(): void;
  cancel(): void;
}

/** Keep the decoder loaded, but isolate its recurrent state and output by utterance. */
export function startLiveRecognition(python: string, directory: string, signal: AbortSignal) {
  const child = Bun.spawn([python, "-I", "-c", script, directory], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    signal,
  });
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
