"use client";

import { useRouter } from "next/navigation";
import { useActionState, useEffect, type ReactNode } from "react";
import { box, button, input, quiet } from "@/lib/styles";
import { connect, setRate, syncNow, type FormState } from "./actions";

const initial: FormState = { error: null, done: 0 };
const Field = ({ name, children }: { name: string; children: ReactNode }) => (
  <label className="flex flex-col gap-1 text-sm">
    {name}
    {children}
  </label>
);
function Submit({ pending, state, children }: { pending: boolean; state: FormState; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <button disabled={pending} className={button}>
        {pending ? "Saving…" : children}
      </button>
      <p role="status" className={`text-sm ${state.error ? "text-red-700 dark:text-red-400" : "text-emerald-700 dark:text-emerald-400"}`}>
        {state.error ?? state.message}
      </p>
    </div>
  );
}

/** Reloads the server-rendered page on an interval, so new runs show up by themselves. */
export function AutoRefresh({ seconds }: { seconds: number }) {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => router.refresh(), seconds * 1000);
    return () => clearInterval(t);
  }, [router, seconds]);
  return null;
}

export function ConnectForm({ org }: { org: string | null }) {
  const [state, action, pending] = useActionState(connect, initial);
  return (
    <form action={action} className={box}>
      <h2 className="text-lg font-semibold">{org ? "Replace the token" : "Connect GitHub"}</h2>
      <p className="text-sm text-zinc-600 dark:text-zinc-400">
        Use a fine-grained token owned by the organisation, with read-only access to Actions and Metadata. It is stored encrypted and never
        shown again.
      </p>
      <div className="flex flex-wrap gap-3">
        <Field name="Organisation">
          <input name="org" required maxLength={39} defaultValue={org ?? ""} readOnly={org !== null} autoComplete="off" className={input} />
        </Field>
        <Field name="Token">
          <input name="token" type="password" required minLength={10} autoComplete="off" className={`${input} w-72`} />
        </Field>
      </div>
      <Submit pending={pending} state={state}>
        {org ? "Save" : "Connect"}
      </Submit>
    </form>
  );
}

export function SyncButton() {
  const [state, action, pending] = useActionState(syncNow, initial);
  return (
    <form action={action}>
      <button disabled={pending} className={quiet}>
        Read GitHub now
      </button>
      <span role="status" className={`ml-2 text-xs ${state.error ? "text-red-700 dark:text-red-400" : ""}`}>
        {state.error ?? state.message}
      </span>
    </form>
  );
}

/** The team's own price for a runner. Empty goes back to GitHub's price, or to none. */
export function RateForm({ runner, rate }: { runner: string; rate: number | null }) {
  const [state, action, pending] = useActionState(setRate, initial);
  return (
    <form action={action} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="runner" value={runner} />
      <input
        name="rate"
        type="number"
        min={0}
        max={100}
        step="any"
        defaultValue={rate ?? ""}
        placeholder="0.00"
        aria-label={`Your price per minute for ${runner}, in dollars`}
        className={`${input} w-24`}
      />
      <button disabled={pending} className={quiet} aria-label={`Save the price for ${runner}`}>
        Save
      </button>
      <span
        role="status"
        className={`text-xs ${state.error ? "text-red-700 dark:text-red-400" : "text-emerald-700 dark:text-emerald-400"}`}
      >
        {state.error ?? state.message}
      </span>
    </form>
  );
}
