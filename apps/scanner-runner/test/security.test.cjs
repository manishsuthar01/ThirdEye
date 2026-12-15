const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { scanSnapshot } = require("../dist/apps/scanner-runner/src/scanners/snapshot.scanner");
const { runAstAnalysis } = require("../dist/packages/analysis/src/ast/engine");

test("snapshot reports paths and credential locations without copying values into findings", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thirdeye-files-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const stripe = "sk_live_" + "s".repeat(32);
    const aws = "AKIA" + "A".repeat(16);
    const db = "postgresql://" + "user:synthetic-pass@localhost/db";
    const redis = "rediss://" + ":another-pass@localhost";
    const files = {
        ".env": "", ".env.production": "", ".env.local": "", ".env.example": "",
        "tls.pem": "", "tls.key": "", "id_rsa": "", "id_rsa.pub": "",
        "backup.sql": "", "export.sql": "-- PostgreSQL database dump",
        "migration.sql": "ALTER TABLE users ADD COLUMN score int;",
        "config.yaml": [aws, stripe, db, redis, "redis://localhost", "redis://:$PASSWORD@localhost", "postgresql://user:\u0024{PASSWORD}@localhost"].join("\n"),
        "app.ts": "const a = process.env.NEXT_PUBLIC_SIGNING_SECRET;\nconst b = import.meta.env.VITE_PRIVATE_TOKEN;\nconst c = process.env.NEXT_PUBLIC_REGION;",
    };
    for (const [file, content] of Object.entries(files)) await fs.writeFile(path.join(root, file), content);
    await fs.mkdir(path.join(root, "nested"));
    await fs.writeFile(path.join(root, "nested", ".env"), "NEXT_PUBLIC_DATABASE_URL=value\nVITE_API_TOKEN=value\nVITE_REGION=eu");
    const first = await scanSnapshot(root);
    const byRule = id => first.filter(f => f.ruleId === "thirdeye.files." + id);
    assert.deepEqual(byRule("dotenv").map(f => f.location.file).sort(), [".env", ".env.local", ".env.production", "nested/.env"]);
    assert.equal(byRule("key-file").length, 3);
    assert.equal(byRule("sql-dump").length, 2);
    assert.equal(byRule("aws-access-key-id").length, 1);
    assert.equal(byRule("stripe-live-key").length, 1);
    assert.deepEqual(byRule("database-url-password").map(f => f.location.startLine), [3, 4]);
    assert.equal(byRule("public-secret-name").length, 4);
    for (const value of [stripe, aws, "synthetic-pass", "another-pass"]) assert.ok(!JSON.stringify(first).includes(value));
    await fs.writeFile(path.join(root, "config.yaml"), "\n" + files["config.yaml"]);
    const second = await scanSnapshot(root);
    assert.deepEqual(second.map(f => f.fingerprint).sort(), first.map(f => f.fingerprint).sort());
});

async function rules(source, file = "server/routes.ts") {
    const findings = await runAstAnalysis(file, source);
    return findings.map(f => f.ruleId.replace(/^thirdeye\./, "")).sort();
}

test("CORS evaluates literal options and header groups independently", async () => {
    assert.deepEqual(await rules('cors({ credentials: true, methods: ["POST"], origin: "*" })'), ["cors.credentialed-wildcard"]);
    assert.deepEqual(await rules('cors({credentials: true, origin: "https://app.example"})'), []);
    const config = 'export default { headers() { return [{source:"/a", headers:[{value:"*", key:"access-control-allow-origin"}]}, {source:"/b", headers:[{key:"Access-Control-Allow-Credentials", value:"true"}]}] } }';
    assert.deepEqual(await rules(config, "web/next.config.mjs"), ["cors.next-wildcard"]);
    assert.deepEqual(await rules(config.replace(']}, {source:"/b", headers:[', ","), "next.config.ts"), ["cors.credentialed-wildcard"]);
    assert.deepEqual(await rules(config), []);
});

test("request-body reads, including Next.js JSON and Express destructuring", async () => {
    assert.deepEqual(await rules('router.post("/pay", (req,res) => { const {price: total, role} = req.body; charge(req.body.amount); });'),
        ["routes.request-body-amount", "routes.request-body-price", "routes.request-body-role"]);
    assert.deepEqual(await rules('export const POST = async request => {const body = await request.json(); return charge(body.amount)}', "app/pay/route.ts"),
        ["routes.request-body-amount"]);
    assert.deepEqual(await rules('app.post("/pay", req => {req.body.amount = product.price; return charge(product.price)})'), []);
});

test("webhooks require a preceding verification on the processing path", async () => {
    const route = code => 'router.post("/stripe/webhook", (req,res) => {' + code + '});';
    const use = "handle(req.body.type);";
    const verify = 'stripe.webhooks.constructEvent(req.body, sig, secret);';
    assert.deepEqual(await rules(route(use)), ["routes.webhook-signature"]);
    assert.deepEqual(await rules(route(verify + use)), []);
    assert.deepEqual(await rules(route("if (debug) {" + verify + "}" + use)), ["routes.webhook-signature"]);
    assert.deepEqual(await rules(route(use + verify)), ["routes.webhook-signature"]);
    assert.deepEqual(await rules(route('const expected = crypto.createHmac("sha256", secret).update(req.body).digest(); if (!crypto.timingSafeEqual(sig, expected)) return res.sendStatus(401);' + use)), []);
    assert.deepEqual(await rules(route('const event = req.body; handle(event);')), ["routes.webhook-signature"]);
    assert.deepEqual(await rules('export async function POST(req) { const body = await req.json(); return dispatch(body.type) }', "app/api/webhooks/route.ts"), ["routes.webhook-signature"]);
});

test("differentiate authentication from object ownership on ID lookups", async () => {
    const lookup = 'db.order.findUnique({where:{id:req.params.id}})';
    const route = code => 'app.get("/orders/:id", async (req,res) => {' + code + '});';
    assert.deepEqual(await rules(route('res.json(await ' + lookup + ')')), ["routes.missing-auth"]);
    assert.deepEqual(await rules(route('if (!req.user) return res.sendStatus(401); res.json(await ' + lookup + ')')), ["routes.unscoped-object-access"]);
    assert.deepEqual(await rules(route('const order = await ' + lookup + '; if (!order || order.ownerId !== req.user.id) return res.sendStatus(403); return res.json(order)')), []);
    assert.deepEqual(await rules(route('return db.order.findFirst({where:{id:req.params.id, ownerId:req.user.id}})')), []);
    assert.deepEqual(await rules(route('await requireOwnership(req.params.id); return ' + lookup)), []);
    assert.deepEqual(await rules(route('return db.order.findUnique({where:{id:serverId}})')), []);
    assert.deepEqual(await rules('async function show(req,res) {return Item.findById(req.params.id)} router.get("/items/:id", requireAuth, show)'), ["routes.unscoped-object-access"]);
    assert.deepEqual(await rules('export async function GET(req, {params}) {const {id} = await params; return db.item.findUnique({where:{id}})}', "src/app/items/[id]/route.ts"), ["routes.missing-auth"]);
    assert.deepEqual(await rules('export default function handler(req,res) {return Order.findById(req.query.id)}', "pages/api/orders/[id].ts"), ["routes.missing-auth"]);
});

test("JWT checks follow imported bindings and the effective literal options", async () => {
    const config = '{ algorithms: ["none"], ignoreExpiration: true }';
    const expected = ["jwt.ignored-expiration", "jwt.unsigned-algorithm"];
    assert.deepEqual(await rules('import jwt from "jsonwebtoken"; jwt.verify(token, key, ' + config + ')'), expected);
    assert.deepEqual(await rules('import {verify as check} from "jsonwebtoken"; check(token, key, ' + config + ')'), expected);
    assert.deepEqual(await rules('const {verify: check} = require("jsonwebtoken"); check(token, key, ' + config + ')', "src/auth.cjs"), expected);
    assert.deepEqual(await rules('const jwt = require("jsonwebtoken"); jwt.verify(token, key, ' + config + ')', "src/auth.js"), expected);
    assert.deepEqual(await rules('import jwt from "jsonwebtoken"; function other(jwt) {jwt.verify(token, key, ' + config + ')}'), []);
    assert.deepEqual(await rules('import jwt from "other-library"; jwt.verify(token, key, ' + config + ')'), []);
    assert.deepEqual(await rules('import jwt from "jsonwebtoken"; jwt.verify(token, key, { algorithms: ["RS256"], ignoreExpiration: false })'), []);
    assert.deepEqual(await rules('import jwt from "jsonwebtoken"; jwt.verify(token, key, {ignoreExpiration:true, ...overrides})'), []);
});

test("compiled runner includes findings and rejects incomplete snapshot comparisons", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thirdeye-runner-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    for (const revision of ["base", "head"]) {
        await fs.mkdir(path.join(root, revision));
        await fs.writeFile(path.join(root, revision, ".env.local"), "");
    }
    await fs.writeFile(path.join(root, "head", "routes.ts"),
        'router.get("/orders/:id", (req,res) => Order.findById(req.params.id));');
    // Only substitute the external executables. Exercise the compiled entry point,
    // scanner wrappers, normalizers and serialized result contract together.
    const preload = path.join(root, "scanner-responses.cjs");
    await fs.writeFile(preload, [
        'const child = require("node:child_process");',
        'child.execFile = function fixtureExecFile() {};',
        'child.execFile[require("node:util").promisify.custom] = async (tool, args) => {',
        '  const scenario = process.env.THIRDEYE_TEST_SCENARIO;',
        '  if (args.at(-1).endsWith("head")) {',
        '    if (tool === "trivy" && scenario === "failed-process") throw Object.assign(Error("fixture"), {code:2,stdout:"{}"});',
        '    if (tool === "trivy" && scenario === "empty-trivy") return {stdout: JSON.stringify({SchemaVersion:2,ArtifactName:"fixture"})};',
        '    if (tool === "opengrep" && scenario === "invalid-report") return {stdout:"{}"};',
        '    if (tool === "opengrep" && scenario === "rule-error") return {stdout:JSON.stringify({results:[],errors:[{level:"error"}]})};',
        '  }',
        '  if (tool === "trivy") return {stdout: JSON.stringify({Results: []})};',
        '  if (tool !== "opengrep") throw Error("unexpected executable");',
        '  return {stdout: JSON.stringify({results:[{check_id:"example.external",path:args.at(-1)+"/config.json",extra:{severity:"INFO"}}]})};',
        '};',
    ].join("\n"));
    const entry = require.resolve("../dist/apps/scanner-runner/src/index.js");
    async function run(scenario, revision = "") {
        await promisify(execFile)(process.execPath, ["--require", preload, entry], {
            env: { ...process.env, INPUT_DIR: root, OUT_DIR: root, JOB_ID: "local-fixture", SCAN_REVISION: revision, THIRDEYE_TEST_SCENARIO: scenario },
        });
        return JSON.parse(await fs.readFile(path.join(root, "results.json"), "utf8"));
    }
    const result = await run("empty-trivy");
    assert.equal(result.status, "SUCCESS", result.errors?.join("\n"));
    assert.equal(result.jobId, "local-fixture");
    assert.deepEqual(result.baseFindings.map(f => f.ruleId).sort(), ["example.external", "thirdeye.files.dotenv"]);
    const baseOnly = await run("empty-trivy", "base");
    const headOnly = await run("empty-trivy", "head");
    assert.deepEqual(baseOnly.baseFindings, result.baseFindings);
    assert.deepEqual(headOnly.headFindings, result.headFindings);
    assert.deepEqual([baseOnly.headFindings, headOnly.baseFindings], [[], []]);
    const base = new Set(result.baseFindings.map(f => f.fingerprint));
    assert.deepEqual(result.headFindings.filter(f => !base.has(f.fingerprint)).map(f => f.ruleId), ["thirdeye.routes.missing-auth"]);
    for (const scenario of ["failed-process", "invalid-report", "rule-error"]) {
        const incomplete = await run(scenario);
        assert.equal(incomplete.status, "FAILED", scenario);
        assert.match(incomplete.errors[0], /^head: (Trivy|OpenGrep)/);
        assert.ok(incomplete.baseFindings.length && incomplete.headFindings.length);
    }
});
