#!/usr/bin/env node
// Checks the one lint finding that needs the page as it stood BEFORE a change: a statement deleted
// from the page while its plan still runs it (lib/fidelity.mjs statementsNoLongerOnPage, lint-plan
// --base). Without the before, such a statement is indistinguishable from a fixture the plan
// invented, and the run stays green on a page that no longer says what it tests. No AWS, no docs
// checkout: the pages are strings, and the one resolvePage case builds its two checkouts in a
// temporary directory.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parsePlan } from "../lib/plan.mjs";
import { statementsNoLongerOnPage } from "../lib/fidelity.mjs";
import { resolvePage } from "../lib/resolve-page.mjs";

let failed = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n       ${String(e.message).split("\n").join("\n       ")}`); }
};

const HYPERTABLE = "SELECT create_hypertable('conditions', by_range('time'));";
const page = (fence, prose = "") => `---\ntitle: t\n---\n\n## Make it a hypertable\n\n${prose}\n\n\`\`\`sql\n${fence}\n\`\`\`\n`;
const PLAN = `<TestPlan>\ntarget: cloud\n1. run SQL: CREATE TABLE conditions (time timestamptz NOT NULL, temp float)\n2. run SQL: ${HYPERTABLE}\n3. expect rows: SELECT 1 FROM timescaledb_information.hypertables WHERE hypertable_name = 'conditions'\n</TestPlan>\n`;
const plan = parsePlan(PLAN).plans[0];
const gone = (base, head) => statementsNoLongerOnPage(base, head, plan).map((d) => `${d.step}: ${d.statement}`);

check("an unchanged page reports nothing", () => {
  assert.deepEqual(gone(page(HYPERTABLE), page(HYPERTABLE)), []);
});
check("a statement deleted from the page while the plan still runs it is reported, with its step", () => {
  const out = gone(page(HYPERTABLE), page("SELECT 1;"));
  assert.equal(out.length, 1, JSON.stringify(out));
  assert.match(out[0], /^2: select create_hypertable\('conditions'/);
});
check("the plan's own fixture (CREATE TABLE) matched nothing before either, so it is never reported", () => {
  assert.ok(!gone(page(HYPERTABLE), page("SELECT 1;")).some((s) => /create table/.test(s)));
});
check("a page placeholder filled in by the plan still counts as on the page", () => {
  assert.deepEqual(gone(page("SELECT create_hypertable('<TABLE>', by_range('time'));"), page("SELECT create_hypertable('<TABLE>', by_range('time'));")), []);
});
check("a rewrite too far from the original for the drift check (new table, new argument) is reported here", () => {
  const out = gone(page(HYPERTABLE), page("SELECT create_hypertable('sensor_data', by_range('ts', INTERVAL '1 day'));"));
  assert.equal(out.length, 1, JSON.stringify(out));
});
check("an inline clause the prose dropped is reported the same way", () => {
  const inlinePlan = parsePlan("<TestPlan>\ntarget: cloud\n1. run SQL: SET LOCAL timescaledb.skip_cagg_invalidation = on\n</TestPlan>").plans[0];
  const before = page("SELECT 1;", "First set `SET LOCAL timescaledb.skip_cagg_invalidation = on` for the session.");
  const after = page("SELECT 1;", "First prepare the session.");
  assert.equal(statementsNoLongerOnPage(before, after, inlinePlan).length, 1);
  assert.equal(statementsNoLongerOnPage(before, before, inlinePlan).length, 0);
});
check("assertions are never graded: an expect rows the page never printed is not a deletion", () => {
  assert.ok(!gone(page(HYPERTABLE), page("SELECT 1;")).some((s) => /^3:/.test(s)));
});
check("resolvePage reads the page, its @partials import and its constants out of the checkout given as root", () => {
  const tmp = mkdtempSync(join(tmpdir(), "lint-base-"));
  try {
    const make = (root, fence, pg) => {
      mkdirSync(join(root, "src", "content", "docs", "learn"), { recursive: true });
      mkdirSync(join(root, "src", "partials"), { recursive: true });
      writeFileSync(join(root, "src", "constants.ts"), `export const PG = "${pg}";\n`);
      writeFileSync(join(root, "src", "partials", "_steps.mdx"), `Run this on {C.PG}:\n\n\`\`\`sql\n${fence}\n\`\`\`\n`);
      writeFileSync(join(root, "src", "content", "docs", "learn", "page.mdx"), `---\ntitle: t\nproducts: [cloud]\n---\nimport Steps from "@partials/_steps.mdx";\n\n<Steps />\n\n${PLAN}`);
    };
    const base = join(tmp, "base"); const head = join(tmp, "head");
    make(base, HYPERTABLE, "PostgreSQL"); make(head, "SELECT 1;", "Postgres");
    const b = resolvePage("learn/page", { root: base });
    const h = resolvePage("learn/page", { root: head });
    assert.match(b.mdx, /Run this on PostgreSQL:/, "base constants");
    assert.match(h.mdx, /Run this on Postgres:/, "head constants, not the base's cache");
    assert.match(b.mdx, /create_hypertable/, "base partial inlined");
    const out = statementsNoLongerOnPage(b.mdx, h.mdx, parsePlan(h.mdx, { products: ["cloud"] }).plans[0]);
    assert.equal(out.length, 1, JSON.stringify(out));
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

process.exit(failed ? 1 : 0);
