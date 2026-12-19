"use server";

import { revalidatePath } from "next/cache";
import { apiDelete, apiPost, apiPut } from "@/lib/api";

export type FormState = { error: string | null; done: number; message?: string };

const field = (form: FormData, name: string) => {
  const v = form.get(name);
  return typeof v === "string" ? v.trim() : "";
};
type Result = Awaited<ReturnType<typeof apiPut>>;
function after(prev: FormState, res: Result, message: string): FormState {
  if (!res.ok) return { done: prev.done, error: res.error };
  revalidatePath("/", "layout");
  return { error: null, done: prev.done + 1, message };
}

export async function connect(prev: FormState, form: FormData): Promise<FormState> {
  const res = await apiPut("/v1/github", { org: field(form, "org"), token: field(form, "token") });
  return after(prev, res, "Connected. Reading the last 60 days has started.");
}

export async function syncNow(prev: FormState): Promise<FormState> {
  return after(prev, await apiPost("/v1/github/sync", {}), "Started.");
}

export async function setRate(prev: FormState, form: FormData): Promise<FormState> {
  const rate = field(form, "rate");
  const res = await apiPut("/v1/rates", { runner: field(form, "runner"), usdPerMinute: rate === "" ? null : Number(rate) });
  return after(prev, res, "Saved.");
}

export async function disconnect(): Promise<void> {
  await apiDelete("/v1/github");
  revalidatePath("/", "layout");
}
