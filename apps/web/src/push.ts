import type { Device } from "@runvo/screens";

const DEVICE = "runvo.push.device";
let temporary: string | undefined;

export function browserNotifications(remember: Device["remember"]): NonNullable<Device["push"]> {
  return {
    id() {
      const existing = remember.get(DEVICE);
      if (existing) return existing;
      temporary ??= deviceId();
      remember.set(DEVICE, temporary);
      return temporary;
    },
    blocked() {
      if (!window.isSecureContext)
        return "Open Runvo over HTTPS (or localhost) to turn on notifications.";
      const appleMobile =
        /iPhone|iPad|iPod/.test(navigator.userAgent) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
      if (
        appleMobile &&
        !matchMedia("(display-mode: standalone)").matches &&
        !("standalone" in navigator && navigator.standalone)
      ) {
        return "Add Runvo to your Home Screen, then open it from there to turn on notifications.";
      }
      if (
        !("serviceWorker" in navigator) ||
        !("PushManager" in window) ||
        !("Notification" in window)
      )
        return "This browser doesn't support push notifications.";
      if (Notification.permission === "denied")
        return "Notifications are blocked. Allow them in your browser settings.";
      return undefined;
    },
    async subscribed() {
      if (!("serviceWorker" in navigator) || !("PushManager" in window)) return false;
      return Boolean(
        await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription(),
      );
    },
    async askPermission() {
      return (
        Notification.permission === "granted" ||
        (await Notification.requestPermission()) === "granted"
      );
    },
    async subscribe(publicKey) {
      const wanted = Uint8Array.from(
        atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")),
        (char) => char.charCodeAt(0),
      );
      await navigator.serviceWorker.register("/push-worker.js", { updateViaCache: "none" });
      const { pushManager } = await navigator.serviceWorker.ready;
      // The server may already have forgotten this endpoint after a 410.
      await (await pushManager.getSubscription())?.unsubscribe();
      const subscription = await pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: wanted,
      });
      const { keys } = subscription.toJSON();
      if (!keys?.p256dh || !keys.auth) throw new Error("The browser didn't provide push keys.");
      return {
        endpoint: subscription.endpoint,
        p256dh: keys.p256dh.replace(/=+$/, ""),
        auth: keys.auth.replace(/=+$/, ""),
      };
    },
    async unsubscribe() {
      if (!("serviceWorker" in navigator) || !("PushManager" in window)) return;
      const subscription = await (
        await navigator.serviceWorker.getRegistration()
      )?.pushManager.getSubscription();
      await subscription?.unsubscribe();
    },
  };
}

function deviceId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 15) | 64;
  bytes[8] = ((bytes[8] ?? 0) & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
