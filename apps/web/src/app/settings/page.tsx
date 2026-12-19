import type { Metadata } from "next";
import { apiGet, configured, ConnectionSchema, RatesSchema } from "@/lib/api";
import { ago, day } from "@/lib/format";
import { quiet } from "@/lib/styles";
import { disconnect } from "../actions";
import { AutoRefresh, ConnectForm, RateForm, SyncButton } from "../forms";
import { Badge, Empty, NeedsKey, Table, Td } from "../ui";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Settings" };
const price = (n: number | null) => (n === null ? "Not known" : n === 0 ? "Free" : `$${n.toFixed(3)}`);

export default async function Settings() {
  if (!configured()) return <NeedsKey />;
  const [github, prices] = await Promise.all([apiGet("/v1/github", ConnectionSchema), apiGet("/v1/rates", RatesSchema)]);
  if (!github || !prices) throw new Error("The API has no settings");
  const c = github.connection;
  const now = Date.now();
  return (
    <div className="space-y-10">
      <h1 className="text-2xl font-semibold">Settings</h1>
      {c ? (
        <section className="space-y-3">
          {c.repos.length === 0 || c.repos.some((r) => !r.caughtUp) ? <AutoRefresh seconds={3} /> : null}
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-lg font-semibold">{c.org}</h2>
            {c.pausedUntil ? (
              <Badge tone="warn">
                Paused until {new Date(c.pausedUntil).toISOString().slice(11, 16)} UTC: GitHub&apos;s hourly limit is nearly used up
              </Badge>
            ) : c.status === "ok" ? (
              <Badge tone="good">Connected</Badge>
            ) : (
              <Badge tone="bad">{c.error ?? "Not working"}</Badge>
            )}
            <SyncButton />
            <form action={disconnect}>
              <button className={quiet}>Disconnect and delete its data</button>
            </form>
          </div>
          <Table
            head={["Repository", "Visibility", "Last read", "State"]}
            {...(c.repos.length ? {} : { empty: <Empty cols={4}>No repositories found yet.</Empty> })}
          >
            {c.repos.map((r) => (
              <tr key={r.name}>
                <Td className="font-medium">{r.name}</Td>
                <Td>{r.private ? "Private" : "Public, free on standard runners"}</Td>
                <Td>{r.syncedAt ? ago(r.syncedAt, now) : "—"}</Td>
                <Td>
                  {r.error ? (
                    <Badge tone="bad">{r.error}</Badge>
                  ) : r.caughtUp ? (
                    <Badge tone="good">Up to date</Badge>
                  ) : (
                    <Badge tone="neutral">Reading, at {day(r.readTo)}</Badge>
                  )}
                </Td>
              </tr>
            ))}
          </Table>
        </section>
      ) : null}
      {!c || c.status === "reconnect" ? <ConnectForm org={c?.org ?? null} /> : null}
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Price per minute</h2>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          GitHub&apos;s own runners have list prices. Set yours for any other runner, such as a hosted provider or your own machines, and
          the costs already stored are worked out again.
        </p>
        <Table
          head={["Runner", "Minutes, 90 days", "GitHub's price", "Your price"]}
          {...(prices.rates.length ? {} : { empty: <Empty cols={4}>Runners show up here once runs have been read.</Empty> })}
        >
          {prices.rates.map((r) => (
            <tr key={r.runner}>
              <Td className="font-medium">{r.runner}</Td>
              <Td className="tabular-nums">{r.minutes.toLocaleString("en-US")}</Td>
              <Td className="tabular-nums">{price(r.listUsdPerMinute)}</Td>
              <Td>{r.fixed ? "—" : <RateForm runner={r.runner} rate={r.usdPerMinute} />}</Td>
            </tr>
          ))}
        </Table>
      </section>
    </div>
  );
}
