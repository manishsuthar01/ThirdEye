import { createHash } from "node:crypto";
import type ts from "typescript";
import type { FindingSource, SecurityFinding } from "@thirdeye/types";

export function reviewFinding(file: ts.SourceFile, node: ts.Node, ruleId: string, source: FindingSource,
    title: string, description: string, identity: string): SecurityFinding {
    const fingerprint = createHash("sha256").update(JSON.stringify([ruleId, file.fileName, identity])).digest("hex");
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    return { ruleId, title, description, fingerprint, source, severity: "medium", category: "sast",
        evidence: [], location: { file: file.fileName, startLine: line, endLine: line } };
}
