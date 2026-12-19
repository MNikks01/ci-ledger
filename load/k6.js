import http from "k6/http";
import { check } from "k6";

// Needs an API with a raised RATE_LIMIT_PER_MINUTE and the team from load/seed.sql.
// Usage: k6 run -e BASE=http://localhost:3000 -e KEY=cil_... load/k6.js
const { BASE, KEY } = __ENV;
const params = (name) => ({ headers: { authorization: `Bearer ${KEY}` }, tags: { name } });

const steady = (exec, rate) => ({
  executor: "constant-arrival-rate",
  exec,
  rate,
  timeUnit: "1s",
  duration: "40s",
  preAllocatedVUs: 20,
  maxVUs: 60,
});
export const options = {
  scenarios: { report: steady("report", 4), list: steady("list", 8), detail: steady("detail", 8) },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    dropped_iterations: ["count<5"],
    "http_req_duration{name:report}": ["p(95)<1000"],
    "http_req_duration{name:list}": ["p(95)<500"],
    "http_req_duration{name:detail}": ["p(95)<500"],
  },
};

export function setup() {
  return { ids: http.get(`${BASE}/v1/workflows?limit=100`, params("setup")).json("workflows.#.id") };
}
const ok = (res) => check(res, { 200: (r) => r.status === 200 });
export const report = () => ok(http.get(`${BASE}/v1/report`, params("report")));
export const list = () => ok(http.get(`${BASE}/v1/workflows?limit=20`, params("list")));
export const detail = ({ ids }) => ok(http.get(`${BASE}/v1/workflows/${ids[Math.floor(Math.random() * ids.length)]}`, params("detail")));
