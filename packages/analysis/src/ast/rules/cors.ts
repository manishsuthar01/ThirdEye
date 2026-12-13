import ts from "typescript";
import type { SecurityFinding } from "@thirdeye/types";
import { reviewFinding } from "./finding";
import { literalProperty } from "./object-property";

function text(value?: ts.Expression): string | undefined {
    return value && ts.isStringLiteralLike(value) ? value.text : undefined;
}

export function checkCors(file: ts.SourceFile): SecurityFinding[] {
    const findings: SecurityFinding[] = [];
    const isConfig = /(?:^|\/)next\.config\.[cm]?[jt]s$/.test(file.fileName);
    const counts = new Map<string, number>();
    function report(node: ts.Node, id: string, title: string, detail: string, route = "") {
        const key = id + ":" + route;
        const count = counts.get(key) ?? 0;
        counts.set(key, count + 1);
        findings.push(reviewFinding(file, node, "thirdeye.cors." + id, "thirdeye_config", title, detail, route + ":" + count));
    }
    function inspect(node: ts.Node): void {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "cors") {
            const arg = node.arguments[0];
            if (arg && ts.isObjectLiteralExpression(arg) && text(literalProperty(arg, "origin")) === "*" &&
                literalProperty(arg, "credentials")?.kind === ts.SyntaxKind.TrueKeyword) {
                report(node, "credentialed-wildcard", "Credentialed CORS uses a wildcard origin",
                    "Browsers reject credentialed reads with a wildcard origin. Configure the intended allowed origins.");
            }
        }
        if (isConfig && ts.isObjectLiteralExpression(node)) {
            const source = text(literalProperty(node, "source"));
            const headers = literalProperty(node, "headers");
            if (source && headers && ts.isArrayLiteralExpression(headers)) {
                const values = new Map<string, string | undefined>();
                for (const header of headers.elements) {
                    if (!ts.isObjectLiteralExpression(header)) continue;
                    const key = text(literalProperty(header, "key"))?.toLowerCase();
                    if (key) values.set(key, text(literalProperty(header, "value")));
                }
                if (values.get("access-control-allow-origin") === "*") {
                    if (values.get("access-control-allow-credentials") === "true") {
                        report(headers, "credentialed-wildcard", "Credentialed CORS uses a wildcard origin",
                            "The same Next.js header group sets wildcard origin and credentials. Browsers reject credentialed reads.", source);
                    } else {
                        report(headers, "next-wildcard", "Next.js route sets a wildcard CORS origin",
                            "Check whether every route matched by this header group is intended for public cross-origin reads.", source);
                    }
                }
            }
        }
        ts.forEachChild(node, inspect);
    }
    inspect(file);
    return findings;
}
