import ts from "typescript";
import type { SecurityFinding } from "@thirdeye/types";
import { registeredRules } from "./rules";

/**
 * Runs AST-based deterministic security rules on source files.
 * Uses the native TypeScript Compiler API.
 */
export async function runAstAnalysis(
    filePath: string,
    fileContent: string
): Promise<SecurityFinding[]> {
    const file = ts.createSourceFile(filePath, fileContent, ts.ScriptTarget.Latest, true);
    return registeredRules.flatMap(rule => rule.check(file, filePath));
}

