import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { chromium, type Page } from "@playwright/test";

export async function record(page: () => Page, path: string) {
  const cache = dirname(dirname(dirname(chromium.executablePath())));
  const folder = (await readdir(cache).catch(() => [])).find((name) => /^ffmpeg-\d+$/.test(name));
  const ffmpeg = Bun.which("ffmpeg") ?? (folder && join(cache, folder, "ffmpeg-linux"));
  if (!ffmpeg) throw Error("Install Playwright Chromium and FFmpeg first.");
  const encoder = Bun.spawn(
    [
      ffmpeg,
      "-loglevel",
      "error",
      "-f",
      "image2pipe",
      "-framerate",
      "4",
      "-c:v",
      "mjpeg",
      "-i",
      "pipe:0",
      "-vf",
      "scale=640:640:force_original_aspect_ratio=decrease,pad=640:640:(ow-iw)/2:(oh-ih)/2",
      "-c:v",
      "libvpx-vp9",
      "-b:v",
      "300k",
      "-threads",
      "2",
      "-y",
      path,
    ],
    { stdin: "pipe", stderr: "pipe" },
  );
  const errors = new Response(encoder.stderr).text();
  const frame = async () => {
    const bytes = await page().screenshot({ type: "jpeg", quality: 55, timeout: 1500 });
    encoder.stdin.write(bytes);
    await encoder.stdin.flush();
  };
  let pending = frame().catch(() => {});
  let busy = true;
  void pending.then(() => {
    busy = false;
  });
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    pending = frame()
      .catch(() => {})
      .finally(() => {
        busy = false;
      });
  }, 250);
  // Limit each clip to two minutes even if the caller disconnects.
  const limit = setTimeout(() => void finish().catch(() => {}), 120_000);
  let done: Promise<void> | undefined;
  function finish() {
    done ??= (async () => {
      clearInterval(timer);
      clearTimeout(limit);
      await pending;
      await encoder.stdin.end();
      if (await encoder.exited) throw Error(`Could not save the video. ${(await errors).trim()}`);
    })();
    return done;
  }
  return finish;
}
