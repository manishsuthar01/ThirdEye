import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { Sandbox, Snapshot } from "@vercel/sandbox";
import { redis, acquireLock, releaseLock } from "../lib/redis";
import { sandboxConfig, type CloudConfig } from "./config";
import { activeSnapshot, publishSnapshot, registryKeys, validateFreshness, MAX_DB_AGE, type Manifest } from "./snapshots";
import { dispose, providerError, runRevision } from "./vercel-runner";

const worker = path.resolve(__dirname, "../..");
const scanner = path.resolve(worker, "../scanner-runner");
const assets = path.join(worker, "sandbox-assets");
const stage = "/tmp/thirdeye-build/";
const run = promisify(execFile);

async function installScanner(vm: Sandbox, signal: AbortSignal) {
    const files: { path: string, localPath: string }[] = [];
    function add(name: string, localPath: string) { files.push({ path: stage + name, localPath }); }
    async function tree(dir: string, prefix: string, extension: string) {
        for (const item of await fs.readdir(dir, { withFileTypes: true })) {
            const local = path.join(dir, item.name);
            const name = prefix + "/" + item.name;
            if (item.isDirectory()) await tree(local, name, extension);
            else if (item.isFile() && item.name.endsWith(extension)) add(name, local);
        }
    }
    await tree(path.join(scanner, "dist/apps/scanner-runner/src"), "dist/apps/scanner-runner/src", ".js");
    await tree(path.join(scanner, "dist/packages/analysis/src/ast"), "dist/packages/analysis/src/ast", ".js");
    add("dist/packages/types/src/scanner-policy.js", path.join(scanner, "dist/packages/types/src/scanner-policy.js"));
    await tree(path.join(scanner, "rules"), "rules", ".yaml");
    await tree(path.join(scanner, "rules"), "rules", ".yml");
    const requireScanner = createRequire(path.join(scanner, "package.json"));
    add("node_modules/typescript/package.json", requireScanner.resolve("typescript/package.json"));
    add("node_modules/typescript/lib/typescript.js", requireScanner.resolve("typescript"));
    add("extract.py", path.resolve(worker, "../source-fetcher/assets/extract.py"));
    const script = (await fs.readFile(path.join(assets, "install.sh"), "utf8")).replace(/\r\n/g, "\n");
    const binaries = (await fs.readFile(path.join(scanner, "install-binaries.sh"), "utf8")).replace(/\r\n/g, "\n");
    await vm.writeFiles([...files, { path: stage + "install.sh", content: script },
        { path: stage + "install-binaries.sh", content: binaries }], { signal });
    const setup = await vm.asUser("root").runCommand({ cmd: "bash", args: [stage + "install.sh"], signal });
    if (setup.exitCode !== 0) throw new Error("Snapshot installation failed: " + (await setup.stderr()).slice(-1500));
}

async function build(cfg: CloudConfig, previous?: Manifest): Promise<Manifest> {
    const signal = AbortSignal.timeout(600000);
    const options = { ...cfg.auth, name: "thirdeye-build-" + randomUUID(), networkPolicy: "allow-all", persistent: false, timeout: 600000,
        resources: { vcpus: cfg.vcpus }, tags: { role: "thirdeye-provision" }, signal } as const;
    const vm = await Sandbox.create(previous
        ? { ...options, source: { type: "snapshot", snapshotId: previous.snapshotId } }
        : options);
    try {
        if (previous) {
            const refreshed = await vm.asUser("root").runCommand({ cmd: "/usr/local/bin/trivy",
                args: ["image", "--download-db-only", "--cache-dir", "/opt/thirdeye/cache"], signal });
            if (refreshed.exitCode !== 0) throw new Error("Trivy database refresh failed");
            const protect = await vm.asUser("root").runCommand("chmod", ["-R", "a+rX,go-w", "/opt/thirdeye/cache"], { signal });
            if (protect.exitCode !== 0) throw new Error("Could not protect refreshed database");
        } else {
            await installScanner(vm, signal);
        }
        const meta = await vm.readFileToBuffer({ path: "/opt/thirdeye/cache/db/metadata.json" }, { signal });
        const db = JSON.parse(meta?.toString() || "null");
        if (db?.Version !== 2 || !Number.isFinite(Date.parse(db.NextUpdate))) throw new Error("Invalid Trivy DB metadata");
        validateFreshness(db.UpdatedAt);
        const digest = await vm.runCommand("sha256sum", ["/opt/thirdeye/cache/db/trivy.db"], { signal });
        const dbSha256 = (await digest.stdout()).split(/\s/)[0];
        if (digest.exitCode !== 0 || !/^[a-f0-9]{64}$/.test(dbSha256)) throw new Error("Database integrity check failed");
        if (previous && Date.parse(db.UpdatedAt) < Date.parse(previous.updatedAt)) throw new Error("Database update moved backwards");
        const rules = await vm.runCommand("bash", ["-ec", "set -o pipefail; cd /rules; find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum"], { signal });
        const rulesSha256 = (await rules.stdout()).split(/\s/)[0];
        if (rules.exitCode !== 0 || !/^[a-f0-9]{64}$/.test(rulesSha256)) throw new Error("Rules integrity check failed");
        const snapshot = await vm.snapshot({ expiration: 7 * 86400000, signal });
        if (!snapshot.expiresAt || snapshot.status !== "created") throw new Error("Snapshot creation failed");
        return { snapshotId: snapshot.snapshotId, expiresAt: snapshot.expiresAt.toISOString(), sizeBytes: snapshot.sizeBytes,
            updatedAt: db.UpdatedAt, nextUpdate: db.NextUpdate, dbSha256, rulesSha256, opengrepVersion: previous?.opengrepVersion ?? "1.33.1", trivyVersion: previous?.trivyVersion ?? "0.77.0" };
    } finally { await dispose(vm); }
}

async function verify(cfg: CloudConfig, candidate: Manifest) {
    const signal = AbortSignal.timeout(cfg.timeoutMs);
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), "thirdeye-smoke-"));
    try {
        const archive = path.join(temp, "fixture.tgz");
        await run("tar", ["-czf", archive, "-C", path.join(worker, "test/fixtures"), "head"]);
        const vm = await Sandbox.create({ ...cfg.auth, name: "thirdeye-verify-" + randomUUID(), source: { type: "snapshot", snapshotId: candidate.snapshotId },
            tags: { role: "thirdeye-verify" }, persistent: false, networkPolicy: "deny-all", timeout: cfg.timeoutMs, resources: { vcpus: cfg.vcpus }, signal });
        try {
            const result = await runRevision(vm, "head", archive, "candidate-smoke", signal);
            for (const source of ["thirdeye_files", "thirdeye_auth", "opengrep", "trivy"]) {
                if (!result.headFindings.some(f => f.source === source)) throw new Error("Smoke fixture missed " + source);
            }
            await vm.writeFiles([{ path: "/tmp/verify.py", localPath: path.join(assets, "verify.py") }], { signal });
            const check = await vm.asUser("thirdeye").runCommand("/usr/bin/python3", ["-I", "/tmp/verify.py"], { signal });
            if (check.exitCode !== 0) throw new Error("Restored snapshot security check failed: " + (await check.stderr()).slice(-500));
        } finally { await dispose(vm); }
    } finally { await fs.rm(temp, { recursive: true, force: true }); }
}

async function manage() {
    const mode = process.argv[2];
    if (mode !== "prepare" && mode !== "refresh-db") throw new Error("Expected prepare or refresh-db");
    const cfg = sandboxConfig();
    if (cfg.provider !== "vercel") throw new Error("Set SANDBOX_PROVIDER=vercel to manage snapshots");
    const keys = registryKeys(cfg);
    const token = await acquireLock(keys.lock, 60 * 60);
    if (!token) throw new Error("Snapshot preparation already in progress");
    try {
        // Server-side timeouts stop abandoned VMs even when no worker survives.
        // Remove only terminal ThirdEye records after the longest possible job.
        for (const role of ["thirdeye-scan", "thirdeye-provision", "thirdeye-verify"]) {
            const signal = AbortSignal.timeout(30000);
            const records = await Sandbox.list({ ...cfg.auth, tags: { role }, signal });
            for await (const record of records) {
                if (record.persistent || record.createdAt > Date.now() - 3600000 ||
                    !["stopped", "aborted", "failed"].includes(record.status)) continue;
                const vm = await Sandbox.get({ ...cfg.auth, name: record.name, resume: false, signal });
                await vm.delete({ deleteOrphanSnapshots: false, signal });
            }
        }
        for (const id of await redis.zrangebyscore(keys.retired, "-inf", Date.now())) {
            try {
                const snap = await Snapshot.get({ ...cfg.auth, snapshotId: id, signal: AbortSignal.timeout(15000) });
                await snap.delete({ signal: AbortSignal.timeout(15000) });
            } catch (error) {
                if ((error as { response?: Response }).response?.status !== 404) throw error;
            }
            await redis.zrem(keys.retired, id);
        }
        let previous: Manifest | undefined;
        if (mode === "refresh-db") {
            const current = await activeSnapshot(cfg, false);
            previous = current;
            const now = Date.now();
            if (Date.parse(current.nextUpdate) > now && Date.parse(current.updatedAt) + MAX_DB_AGE > now + cfg.timeoutMs
                && Date.parse(current.expiresAt) > now + 86400000) {
                const existing = await Snapshot.get({ ...cfg.auth, snapshotId: current.snapshotId, signal: AbortSignal.timeout(15000) });
                if (existing.status !== "created") throw new Error("Active scanner snapshot is missing");
                console.log("Database is current", JSON.stringify(current));
                return;
            }
        }
        const candidate = await build(cfg, previous);
        try { await verify(cfg, candidate); }
        catch (error) {
            const snapshot = await Snapshot.get({ ...cfg.auth, snapshotId: candidate.snapshotId, signal: AbortSignal.timeout(15000) });
            await snapshot.delete({ signal: AbortSignal.timeout(15000) });
            throw error;
        }
        // An ambiguous Redis response may already have committed. Never delete a
        // candidate after publication is attempted. Unpublished orphans expire.
        await publishSnapshot(cfg, token, candidate);
        console.log("Active scanner snapshot", JSON.stringify(candidate));
    } finally { await releaseLock(keys.lock, token); }
}

manage().catch(error => { console.error(providerError(error).message); process.exitCode = 1; })
    .finally(() => redis.disconnect());
