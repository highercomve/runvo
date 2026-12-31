import type { Client } from "@runvo/client";
import { type ToolName, toolLabel } from "@runvo/core";
import {
  type BufferLine,
  extractLinksFromBufferLines,
  mergeTerminalLinks,
  showHiddenChars,
} from "@runvo/screens";
import { useEffect, useRef, useState } from "react";
import { PageShell } from "./components";

const encoder = new TextEncoder();

const KEYS: { label: string; aria: string; seq: string }[] = [
  { label: "Enter", aria: "Send Enter key", seq: "\r" },
  { label: "Esc", aria: "Send Escape key", seq: "\x1b" },
  { label: "Tab", aria: "Send Tab key", seq: "\t" },
  { label: "↑", aria: "Send Up arrow", seq: "\x1b[A" },
  { label: "↓", aria: "Send Down arrow", seq: "\x1b[B" },
  { label: "←", aria: "Send Left arrow", seq: "\x1b[D" },
  { label: "→", aria: "Send Right arrow", seq: "\x1b[C" },
  { label: "Ctrl-D", aria: "Send Ctrl-D", seq: "\x04" },
  { label: "Ctrl-C", aria: "Send Ctrl-C", seq: "\x03" },
];

type ConnectionState = "connecting" | "connected" | "reconnecting" | "ended" | "failed";

function readBuffer(term: import("@xterm/xterm").Terminal): BufferLine[] {
  const buf = term.buffer.active;
  const lines: BufferLine[] = [];
  for (let i = 0; i < buf.length; i++) {
    const line = buf.getLine(i);
    if (!line) continue;
    const raw = line.translateToString(false);
    const trimmedRight = line.translateToString(true);
    const full = raw.length >= term.cols && trimmedRight.length >= term.cols - 1;
    lines.push({ text: trimmedRight, isWrapped: line.isWrapped, full });
  }
  return lines;
}

/**
 * xterm writes its colours and sizes into `<style>` elements, which our security rules block. A
 * sheet made by our own code may do it.
 */
function adoptStyles(host: HTMLElement): () => void {
  const sheet = new CSSStyleSheet();
  const copy = () =>
    sheet.replaceSync(
      [...host.querySelectorAll("style")].map((style) => style.textContent).join("\n"),
    );
  copy();
  const changes = new MutationObserver(copy);
  changes.observe(host, { childList: true, subtree: true, characterData: true });
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  return () => {
    changes.disconnect();
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((other) => other !== sheet);
  };
}

type TerminalProps = {
  client: Client;
  terminalId: string;
  onBack(): void;
  tool?: ToolName;
  agent?: string;
};

export function TerminalSignInPage({ onHome, ...terminal }: TerminalProps & { onHome(): void }) {
  const back = terminal.tool ? "Tools" : "Agents";
  return (
    <PageShell
      onHome={onHome}
      breadcrumbs={
        <>
          <span>/</span>
          <button
            type="button"
            className="cursor-pointer hover:underline"
            onClick={terminal.onBack}
          >
            {back}
          </button>
          <span>/</span>
          <span>Sign in</span>
        </>
      }
      right={
        <button type="button" className="btn min-h-11" onClick={terminal.onBack}>
          Back to {back}
        </button>
      }
    >
      <TerminalSignIn {...terminal} />
    </PageShell>
  );
}

export function TerminalSignIn({ client, terminalId, onBack, tool, agent }: TerminalProps) {
  const back = agent ? "Chat" : tool ? "Tools" : "Agents";
  const hostRef = useRef<HTMLDivElement>(null);
  const sendRef = useRef<(data: Uint8Array) => void>(() => {});
  const [status, setStatus] = useState<ConnectionState>("connecting");
  const [error, setError] = useState<string | undefined>();
  const [links, setLinks] = useState<string[]>([]);
  const [code, setCode] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();

  useEffect(() => {
    let disposed = false;
    let ended = false;
    let activeSocket: Awaited<ReturnType<Client["transfers"]["terminal"]>> | undefined;
    let connecting = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let hasConnectedOnce = false;
    let term: import("@xterm/xterm").Terminal | undefined;
    let fitAddon: import("@xterm/addon-fit").FitAddon | undefined;
    let resizeObserver: ResizeObserver | undefined;

    const refresh = () => {
      if (!term) return;
      const lines = readBuffer(term);
      setCode(
        /\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/.exec(
          lines.map((line) => (line.isWrapped ? "" : "\n") + line.text).join(""),
        )?.[0],
      );
      const found = extractLinksFromBufferLines(lines);
      if (found.length === 0) return;
      setLinks((prev) => mergeTerminalLinks(prev, found, 2));
    };

    let forgetStyles = () => {};
    const scheduleReconnect = () => {
      if (disposed || ended || reconnectTimer) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        void connect();
      }, 1000);
    };

    const connect = async () => {
      if (disposed || ended || activeSocket || connecting) return;
      connecting = true;
      try {
        const session = await client.transfers.terminal(terminalId);
        if (disposed) {
          session.close();
          return;
        }
        activeSocket = session;
        // On reconnect, the server sends the last screen again: reset so output doesn't double up.
        if (hasConnectedOnce) {
          term?.reset();
        }
        hasConnectedOnce = true;
        sendRef.current = (keys) => session.type(keys);
        setStatus("connected");
        setError(undefined);
        if (term) {
          session.resize(term.cols, term.rows);
        }
        try {
          for await (const chunk of session.shown) {
            if (disposed) break;
            if (term) {
              term.write(chunk, refresh);
            }
          }
          if (!disposed) {
            ended = true;
            setStatus("ended");
          }
        } catch {
          if (!disposed) {
            setStatus("reconnecting");
            setError("Connection lost. Trying again...");
            scheduleReconnect();
          }
        } finally {
          if (!disposed) sendRef.current = () => {};
          if (activeSocket === session) activeSocket = undefined;
        }
      } catch {
        if (!disposed) {
          setStatus("reconnecting");
          setError("Connection lost. Trying again...");
          scheduleReconnect();
        }
      } finally {
        connecting = false;
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible" && !disposed && !ended && !activeSocket) {
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = undefined;
        }
        void connect();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    const start = async () => {
      // Load xterm and its fit addon only on this page.
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
        import("@xterm/xterm/css/xterm.css"),
      ]);
      if (disposed || !hostRef.current) return;

      term = new Terminal({
        cursorBlink: true,
        fontSize: 14,
        fontFamily:
          'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
        convertEol: true,
      });
      fitAddon = new FitAddon();
      term.loadAddon(fitAddon);
      term.open(hostRef.current);
      forgetStyles = adoptStyles(hostRef.current);
      fitAddon.fit();

      // People press Ctrl-C to copy the code. It must not end the sign-in: the button below does
      // that. The browser still copies the selection.
      term.attachCustomKeyEventHandler(
        (event) => !(event.ctrlKey && event.key.toLowerCase() === "c"),
      );
      term.onData((data) => {
        // Never store or log anything typed here.
        sendRef.current(encoder.encode(data));
      });

      resizeObserver = new ResizeObserver(() => {
        if (!fitAddon || !term) return;
        fitAddon.fit();
        activeSocket?.resize(term.cols, term.rows);
      });
      resizeObserver.observe(hostRef.current);

      void connect();
    };

    void start();

    return () => {
      disposed = true;
      sendRef.current = () => {};
      document.removeEventListener("visibilitychange", onVisibility);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      resizeObserver?.disconnect();
      activeSocket?.close();
      activeSocket = undefined;
      forgetStyles();
      term?.dispose();
    };
  }, [client, terminalId]);

  const sendKey = (seq: string) => {
    sendRef.current(encoder.encode(seq));
  };

  const pasteFromClipboard = async () => {
    setNotice(undefined);
    const send = sendRef.current;
    try {
      const text = await navigator.clipboard.readText();
      if (text && sendRef.current === send) send(encoder.encode(text));
    } catch {
      setNotice("Could not read clipboard. Paste inside the terminal instead.");
    }
  };

  const copyCode = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice("Code copied.");
    } catch {
      setNotice("Could not copy the code. Select it and copy it yourself.");
    }
  };

  const statusText =
    status === "connected"
      ? "Connected"
      : status === "ended"
        ? "Sign-in terminal ended."
        : status === "reconnecting"
          ? "Reconnecting..."
          : status === "failed"
            ? "Could not connect."
            : "Connecting...";

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-bold tracking-tight">
            {tool ? `${toolLabel(tool)} sign-in` : `${agent ?? "Agent"} sign-in`}
          </h1>
          <p className="text-xs" style={{ color: "var(--muted)" }}>
            Nothing typed or shown here is stored or logged.
          </p>
        </div>
        <span
          role="status"
          className="text-xs font-semibold px-2.5 py-1 rounded-full border"
          style={
            status === "connected"
              ? {
                  backgroundColor: "var(--good-soft)",
                  color: "var(--good)",
                  borderColor: "var(--good)",
                }
              : status === "ended"
                ? {
                    backgroundColor: "var(--quiet-soft)",
                    color: "var(--quiet)",
                    borderColor: "var(--line)",
                  }
                : {
                    backgroundColor: "var(--asks-soft)",
                    color: "var(--asks-ink)",
                    borderColor: "var(--asks)",
                  }
          }
        >
          {statusText}
        </span>
      </div>

      {status === "ended" ? (
        <div className="card p-4 flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm font-medium">
            The sign-in terminal ended. Check {back} to see whether it worked. If you had not
            finished on the other page yet, start again: the old code no longer works.
          </p>
          <button type="button" className="btn btn-primary min-h-[44px] shrink-0" onClick={onBack}>
            Back to {back}
          </button>
        </div>
      ) : null}

      {error ? (
        <p role="status" className="text-sm font-medium" style={{ color: "var(--asks-ink)" }}>
          {showHiddenChars(error)}
        </p>
      ) : null}

      {code && status !== "ended" ? (
        <div className="card p-3 flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm">
            Your code: <code className="text-lg font-bold">{code}</code>
          </p>
          <button type="button" className="btn min-h-[44px]" onClick={() => void copyCode(code)}>
            Copy code
          </button>
        </div>
      ) : null}

      {links.length > 0 ? (
        <section className="card p-3 space-y-2" aria-label="Sign-in links">
          <div className="text-xs font-semibold" style={{ color: "var(--muted)" }}>
            Tap to open sign-in link
          </div>
          <div className="flex flex-col gap-2">
            {links.map((url) => (
              <a
                key={url}
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-primary min-h-[44px] justify-start text-sm break-all no-underline"
              >
                Open{" "}
                {showHiddenChars(url.length > 60 ? `${url.slice(0, 45)}…${url.slice(-10)}` : url)}
              </a>
            ))}
          </div>
        </section>
      ) : null}

      <section
        className="card p-2 overflow-hidden"
        style={{ backgroundColor: "#000000" }}
        aria-label="Sign-in terminal"
      >
        <div ref={hostRef} className="w-full h-[360px] sm:h-[440px]" />
      </section>

      <div className="flex flex-wrap gap-2" role="toolbar" aria-label="Terminal keys">
        <button
          type="button"
          className="btn min-h-[44px] min-w-[44px]"
          disabled={status !== "connected"}
          onClick={() => void pasteFromClipboard()}
        >
          Paste
        </button>
        {KEYS.filter((item) => tool || item.label !== "Ctrl-D").map((item) => (
          <button
            key={item.label}
            type="button"
            className="btn min-h-[44px] min-w-[44px]"
            aria-label={item.aria}
            onClick={() => sendKey(item.seq)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {notice ? (
        <p role="status" className="text-sm font-medium">
          {notice}
        </p>
      ) : null}
    </div>
  );
}
