import type { AskId, RunId, Time } from "./base";

export type AskKind = "approval" | "question" | "permission" | "work_limit" | "finish" | "knowledge" | "start" | "sign_in" | "unclear";
export type PushSubscription = { endpoint: string; p256dh: string; auth: string };
export type PushMessage = { title: string; body: string; path: string; tag: string };
export type PushNotice = { kind: AskKind | "quota"; ask: AskId } | { kind: "failed"; run: RunId } | { kind: "test" };
export type PushItem = { ask: AskId } | { failed: RunId } | { test: string };
export type PushDelivery = { tag: string; items: PushItem[]; devices: string[]; failures: number };
export type PushQueue = { pending: PushItem[]; nextAt: Time; active?: PushDelivery };
