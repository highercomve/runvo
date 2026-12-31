import { Utils } from "electrobun/main";
import { fingerprint } from "./notifications";

type Notice = { title: string; body: string; path: string; tag: string };
const markupBody = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function nativeNotifications(open: (path: unknown) => void) {
  if (process.platform !== "linux") {
    if (Utils.notificationCapabilities.clickEvents) {
      Utils.onNotificationClick(({ data, actionIdentifier }) => {
        if (actionIdentifier === "default") open(data);
      });
    }
    return {
      show: ({ title, body, path, tag }: Notice) =>
        void Utils.showNotification({
          id: fingerprint(path + ":" + tag),
          title,
          body,
          data: path,
          silent: true,
        }),
    };
  }

  const PATH = process.env.PATH;
  const command = Bun.which("notify-send", { PATH });
  if (!command) return { blocked: "Install notify-send to turn on desktop notifications." };
  const gdbus = Bun.which("gdbus", { PATH });
  if (!gdbus) return { blocked: "Install gdbus to turn on desktop notifications." };
  const help = Bun.spawnSync([command, "--help"], { stderr: "ignore" }).stdout.toString();
  // Older notify-send versions buffer the ID until the action or dismissal.
  const lineBuffer =
    help.includes("--print-id") && help.includes("--action")
      ? Bun.which("stdbuf", { PATH })
      : undefined;
  const waiting = new Set<Bun.Subprocess>();
  return {
    close() {
      for (const program of waiting) program.kill();
    },
    async show({ title, body, path }: Notice) {
      const failed = new Error("The desktop notification service did not accept the message.");
      const service = "org.freedesktop.Notifications";
      const query = Bun.spawn(
        [
          gdbus,
          "call",
          "--session",
          "--dest",
          service,
          "--object-path",
          "/org/freedesktop/Notifications",
          "--method",
          service + ".GetCapabilities",
          "--timeout",
          "5",
        ],
        {
          stdout: "pipe",
          stderr: "ignore",
        },
      );
      waiting.add(query);
      const [capabilities, code] = await Promise.all([
        new Response(query.stdout).text(),
        query.exited,
      ]).finally(() => waiting.delete(query));
      if (code !== 0) throw failed;
      const actions =
        lineBuffer && /[[,]\s*'actions'\s*[,\]]/.test(capabilities) ? lineBuffer : undefined;
      const text = /[[,]\s*'body-markup'\s*[,\]]/.test(capabilities) ? markupBody(body) : body;
      // notify-send interprets backslash escapes in the body.
      const args = [
        command,
        "--app-name=Runvo",
        "--hint=boolean:suppress-sound:true",
        "--",
        title,
        text.replaceAll("\\", "\\\\"),
      ];
      if (actions)
        args.splice(0, 1, actions, "-oL", command, "--print-id", "--action=default=Open Runvo");
      const program = Bun.spawn(args, {
        stdout: actions ? "pipe" : "ignore",
        stderr: "ignore",
      });
      waiting.add(program);
      const timeout = setTimeout(() => program.kill(), 10_000);
      if (!program.stdout) {
        try {
          if ((await program.exited) !== 0) throw failed;
        } finally {
          clearTimeout(timeout);
          waiting.delete(program);
        }
        return;
      }
      const accepted = Promise.withResolvers<void>();
      const reader = program.stdout.pipeThrough(new TextDecoderStream()).getReader();
      void (async () => {
        let output = "";
        let first = true;
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            output += chunk.value;
            const lines = output.split("\n");
            output = lines.pop() ?? "";
            for (const line of lines) {
              if (first) {
                first = false;
                clearTimeout(timeout);
                if (!/^[1-9]\d*$/.test(line)) {
                  program.kill();
                  throw failed;
                }
                accepted.resolve();
              } else if (line === "default") open(path);
            }
          }
          if (first) throw failed;
        } catch {
          accepted.reject(failed);
        } finally {
          clearTimeout(timeout);
          waiting.delete(program);
          reader.releaseLock();
        }
      })();
      await accepted.promise;
    },
  };
}
