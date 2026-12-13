import fs from "node:fs/promises";
import path from "node:path";
import type { FindingSeverity, SecurityFinding } from "@thirdeye/types";
import { runAstAnalysis } from "../../../../packages/analysis/src/ast/engine";
import { generateFingerprint } from "../normalizer/fingerprint";

const scriptFile = /\.[cm]?[jt]sx?$/i;
const maxContentBytes = 1024 * 1024;
const skipDirectories = new Set([".git", "node_modules", ".next"]);

interface ContentRule {
    id: string;
    pattern: RegExp;
    title: string;
    severity: FindingSeverity;
}

const credentials: ContentRule[] = [
    {
        id: "aws-access-key-id",
        pattern: /\bAKIA[A-Z0-9]{16}\b/g,
        title: "AWS access key ID committed. Review the associated credentials.",
        severity: "medium",
    },
    {
        id: "stripe-live-key",
        pattern: /\bsk_live_[A-Za-z0-9]{16,}\b/g,
        title: "Possible live Stripe secret key committed.",
        severity: "high",
    },
    {
        id: "database-url-password",
        pattern: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?):\/\/[^\s:/@'"<>]*:(?!\$\w+@|%[\w]+%@)[^\s/@'"<>{}]+@(?:[\w.-]+|\[[\da-f:]+\])/gi,
        title: "Database or Redis connection URL contains a literal password.",
        severity: "high",
    },
];

const publicVariable: ContentRule = {
    id: "public-secret-name",
    pattern: /(?:\b(?:process\.env|import\.meta\.env)(?:\.|\[\s*["'])|\b(?=(?:NEXT_PUBLIC_|VITE_)[A-Z0-9_]*["']?\s*[:=]))((?:NEXT_PUBLIC_|VITE_)(?=[A-Z0-9_]*(?:SECRET|PRIVATE|TOKEN|DATABASE_URL))[A-Z0-9_]+)\b/g,
    title: "A browser-exposed environment variable has a sensitive name. Check the value used by the client build.",
    severity: "medium",
};

export async function scanSnapshot(root: string): Promise<SecurityFinding[]> {
    const findings = new Map<string, SecurityFinding>();

    async function scanFile(file: string): Promise<void> {
        const name = path.posix.basename(file);
        function report(id: string, title: string, severity: FindingSeverity, line = 1, identity = "") {
            const ruleId = "thirdeye.files." + id;
            const fingerprint = generateFingerprint(ruleId, file, identity);
            if (findings.has(fingerprint)) return;
            findings.set(fingerprint, {
                fingerprint, ruleId, title, severity, description: title,
                source: "thirdeye_files", category: "secret", evidence: [],
                location: { file, startLine: line, endLine: line },
            });
        }

        if (/^\.env(?:\.local|\.production)?$/.test(name)) {
            report("dotenv", "Committed environment configuration may contain deployment secrets.", "medium");
        }
        if (/\.(?:pem|key)$/i.test(name) || name === "id_rsa") {
            report("key-file", "Review this committed key file for private key material.", "medium");
        }
        const handle = await fs.open(path.join(root, file), "r");
        let content: string;
        let complete: boolean;
        try {
            const { size } = await handle.stat();
            const buffer = Buffer.alloc(Math.min(size, maxContentBytes));
            let offset = 0;
            while (offset < buffer.length) {
                const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
                if (!bytesRead) break;
                offset += bytesRead;
            }
            const bytes = buffer.subarray(0, offset);
            if (bytes.includes(0)) return;
            content = bytes.toString("utf8");
            complete = offset === size;
        } finally {
            await handle.close();
        }

        if (/\.sql$/i.test(name) && (
            /(?:^|[._-])(?:dump|backup)(?:[._-]|$)/i.test(name) ||
            /^(?:-- (?:PostgreSQL database dump|MySQL dump|MariaDB dump)|COPY [^\r\n]+ FROM stdin;)/im.test(content)
        )) {
            report("sql-dump", "Possible database dump committed. Review the exported data.", "medium");
        }
        const checks = scriptFile.test(name) || /^\.env(?:\.|$)/.test(name) || /\.(?:sh|ya?ml|toml|json)$/i.test(name)
            ? [...credentials, publicVariable] : credentials;
        const lines = content.split("\n");
        for (let i = 0; i < lines.length; i++) {
            for (const rule of checks) {
                for (const match of lines[i].matchAll(rule.pattern)) {
                    report(rule.id, rule.title, rule.severity, i + 1, match[1] ?? match[0]);
                }
            }
        }
        if (complete && scriptFile.test(name) && !name.endsWith(".d.ts")) {
            for (const finding of await runAstAnalysis(file, content)) {
                findings.set(finding.fingerprint, finding);
            }
        }
    }

    async function visit(directory: string): Promise<void> {
        for (const entry of await fs.readdir(path.join(root, directory), { withFileTypes: true })) {
            const file = path.posix.join(directory, entry.name);
            if (entry.isDirectory() && !skipDirectories.has(entry.name)) await visit(file);
            if (entry.isFile()) await scanFile(file);
        }
    }
    await visit("");
    return [...findings.values()];
}
