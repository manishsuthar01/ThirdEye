import type ts from "typescript";
import type { SecurityFinding } from "@thirdeye/types";
import { checkRoutes } from "./routes";
import { checkCors } from "./cors";

export interface AstRule {
    id: string;
    name: string;
    description: string;
    check(sourceFile: ts.SourceFile, filePath: string): SecurityFinding[];
}

export const registeredRules: AstRule[] = [{
    id: "thirdeye.routes",
    name: "Route trust boundaries",
    description: "Review request fields, webhook processing and object access in route handlers.",
    check: checkRoutes,
}, {
    id: "thirdeye.cors",
    name: "CORS configuration",
    description: "Inspect literal Express CORS options and Next.js response header groups.",
    check: checkCors,
}];

