import ts from "typescript";
import type { SecurityFinding } from "@thirdeye/types";
import { reviewFinding } from "./finding";
import { literalProperty } from "./object-property";

// Bind identifiers in this file only. Never resolve modules from the scanned repository.
function localChecker(file: ts.SourceFile): ts.TypeChecker {
    const options = { noLib: true, noResolve: true, allowJs: true };
    const host: ts.CompilerHost = {
        getSourceFile: name => name === file.fileName ? file : undefined,
        getDefaultLibFileName: () => "", writeFile: () => {},
        getCurrentDirectory: () => "/", getDirectories: () => [],
        fileExists: name => name === file.fileName, readFile: () => undefined,
        getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true, getNewLine: () => "\n",
    };
    return ts.createProgram([file.fileName], options, host).getTypeChecker();
}

export function checkJwt(file: ts.SourceFile): SecurityFinding[] {
    if (!file.text.includes("jsonwebtoken")) return [];
    const checker = localChecker(file);
    const bindings = new Map<ts.Symbol, "namespace" | "verify">();
    function bind(name: ts.Identifier, kind: "namespace" | "verify") {
        const symbol = checker.getSymbolAtLocation(name);
        if (symbol) bindings.set(symbol, kind);
    }
    for (const statement of file.statements) {
        if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) &&
            statement.moduleSpecifier.text === "jsonwebtoken" && !statement.importClause?.isTypeOnly) {
            const clause = statement.importClause;
            if (clause?.name) bind(clause.name, "namespace");
            const names = clause?.namedBindings;
            if (names && ts.isNamespaceImport(names)) bind(names.name, "namespace");
            if (names && ts.isNamedImports(names)) {
                for (const item of names.elements) {
                    if (!item.isTypeOnly && (item.propertyName ?? item.name).text === "verify") bind(item.name, "verify");
                }
            }
        }
        if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
        for (const decl of statement.declarationList.declarations) {
            const call = decl.initializer;
            if (!call || !ts.isCallExpression(call) || !ts.isIdentifier(call.expression) || call.expression.text !== "require" ||
                checker.getSymbolAtLocation(call.expression)?.declarations?.some(d => ts.isVariableDeclaration(d) || ts.isFunctionDeclaration(d) || ts.isImportClause(d)) ||
                !call.arguments[0] || !ts.isStringLiteral(call.arguments[0]) || call.arguments[0].text !== "jsonwebtoken") continue;
            if (ts.isIdentifier(decl.name)) bind(decl.name, "namespace");
            if (ts.isObjectBindingPattern(decl.name)) {
                for (const item of decl.name.elements) {
                    if (!item.dotDotDotToken && ts.isIdentifier(item.name) && (item.propertyName ?? item.name).getText(file) === "verify") bind(item.name, "verify");
                }
            }
        }
    }
    const findings: SecurityFinding[] = [];
    const occurrences = new Map<string, number>();
    function inspect(node: ts.Node): void {
        if (ts.isCallExpression(node)) {
            const target = node.expression;
            const receiver = ts.isPropertyAccessExpression(target) && target.name.text === "verify" ? target.expression : undefined;
            const symbol = checker.getSymbolAtLocation(receiver ?? target);
            const options = node.arguments[2];
            if (symbol && bindings.get(symbol) === (receiver ? "namespace" : "verify") && options && ts.isObjectLiteralExpression(options)) {
                const token = node.arguments[0].getText(file);
                function report(id: string, option: ts.Node, title: string, message: string) {
                    const key = id + ":" + target.getText(file) + ":" + token;
                    const count = occurrences.get(key) ?? 0;
                    occurrences.set(key, count + 1);
                    findings.push(reviewFinding(file, option, "thirdeye.jwt." + id, "thirdeye_auth", title, message, key + ":" + count));
                }
                const algorithms = literalProperty(options, "algorithms");
                if (algorithms && ts.isArrayLiteralExpression(algorithms) &&
                    algorithms.elements.some(item => ts.isStringLiteralLike(item) && item.text === "none")) {
                    report("unsigned-algorithm", algorithms, "JWT verification allows the unsigned algorithm",
                        "The verification allowlist includes none. Review the expected signing algorithm and verification key.");
                }
                const expiration = literalProperty(options, "ignoreExpiration");
                if (expiration?.kind === ts.SyntaxKind.TrueKeyword) {
                    report("ignored-expiration", expiration, "JWT verification skips expiration",
                        "This verification call disables expiration checks. Confirm that the caller enforces the intended token lifetime.");
                }
            }
        }
        ts.forEachChild(node, inspect);
    }
    if (bindings.size) inspect(file);
    return findings;
}
