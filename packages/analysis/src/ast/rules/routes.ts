import ts from "typescript";
import type { SecurityFinding } from "@thirdeye/types";
import { reviewFinding } from "./finding";

type Handler = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;
type Resolve = (node: ts.Expression) => string;

interface Route {
    handler: Handler;
    path: string;
    method: string;
    middleware: string[];
    next: boolean;
}

function visit(node: ts.Node, check: (node: ts.Node) => void, skipFunctions = false): void {
    if (skipFunctions && ts.isFunctionLike(node)) return;
    check(node);
    ts.forEachChild(node, child => visit(child, check, skipFunctions));
}

function unwrap(expr: ts.Expression): ts.Expression {
    while (ts.isAwaitExpression(expr) || ts.isParenthesizedExpression(expr) ||
        ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) expr = expr.expression;
    return expr;
}

// Track straightforward aliases within a handler, including destructured request bodies and params.
function expressionResolver(aliases: Map<string, string>): Resolve {
    function resolve(expr: ts.Expression): string {
        const node = unwrap(expr);
        if (ts.isIdentifier(node)) return aliases.get(node.text) ?? node.text;
        if (ts.isPropertyAccessExpression(node)) return resolve(node.expression) + "." + node.name.text;
        if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
            return resolve(node.expression) + "." + node.argumentExpression.text;
        }
        if (ts.isCallExpression(node)) {
            const callee = resolve(node.expression);
            if (callee === "request.json") return "request.body";
            if ((callee === "JSON.parse" || callee === "Buffer.from") && node.arguments[0]) return resolve(node.arguments[0]);
            if (callee === "request.text") return "request.raw";
            return callee + "()";
        }
        return "";
    }
    return resolve;
}

function bind(name: ts.BindingName, value: string, aliases: Map<string, string>): void {
    if (ts.isIdentifier(name)) {
        aliases.set(name.text, value);
    } else if (ts.isObjectBindingPattern(name)) {
        for (const element of name.elements) {
            if (element.dotDotDotToken) continue;
            const key = element.propertyName ?? element.name;
            if (ts.isIdentifier(key) || ts.isStringLiteral(key)) bind(element.name, value + "." + key.text, aliases);
        }
    }
}

function routesIn(file: ts.SourceFile): Route[] {
    const routes: Route[] = [];
    const named = new Map<string, Handler>();
    const next = /(?:^|\/)app\/(?:.*\/)?route\.[cm]?[jt]sx?$/i.test(file.fileName);
    const pagesApi = /(?:^|\/)pages\/api\//.test(file.fileName);
    for (const statement of file.statements) {
        const exported = ts.canHaveModifiers(statement) &&
            ts.getModifiers(statement)?.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword);
        function register(name: string, handler: Handler) {
            named.set(name, handler);
            if (next && exported && /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(name)) {
                routes.push({ handler, path: file.fileName, method: name, middleware: [], next: true });
            }
        }
        if (ts.isFunctionDeclaration(statement) && statement.name) register(statement.name.text, statement);
        if (ts.isVariableStatement(statement)) {
            for (const decl of statement.declarationList.declarations) {
                if (ts.isIdentifier(decl.name) && decl.initializer &&
                    (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) {
                    register(decl.name.text, decl.initializer);
                }
            }
        }
    }
    if (pagesApi) {
        for (const statement of file.statements) {
            let handler: Handler | undefined;
            if (ts.isFunctionDeclaration(statement) && statement.modifiers?.some(mod => mod.kind === ts.SyntaxKind.DefaultKeyword)) {
                handler = statement;
            } else if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
                const expr = statement.expression;
                if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) handler = expr;
                if (ts.isIdentifier(expr)) handler = named.get(expr.text);
            }
            if (handler) routes.push({ handler, path: file.fileName, method: "ALL", next: false, middleware: [] });
        }
    }
    visit(file, node => {
        if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
        const method = node.expression.name.text;
        if (!/^(get|post|patch|put|delete|all)$/.test(method)) return;
        const [path, ...callbacks] = node.arguments;
        if (!path || !ts.isStringLiteralLike(path) || !path.text.startsWith("/")) return;
        const last = callbacks.pop();
        if (!last) return;
        const handler = ts.isIdentifier(last) ? named.get(last.text) :
            ts.isFunctionExpression(last) || ts.isArrowFunction(last) ? last : undefined;
        if (handler) routes.push({ handler, method, path: path.text, next: false,
            middleware: callbacks.map(callback => callback.getText(file)) });
    });
    return routes;
}

function exits(statement: ts.Statement): boolean {
    if (ts.isBlock(statement)) return statement.statements.some(exits);
    return ts.isReturnStatement(statement) || ts.isThrowStatement(statement);
}

// Only earlier statements in enclosing blocks dominate this use. A verifier inside
// an unrelated conditional or nested callback cannot protect it.
function priorStatements(node: ts.Node, boundary: ts.Node): ts.Statement[] {
    const earlier: ts.Statement[] = [];
    for (let current = node; current !== boundary && current.parent; current = current.parent) {
        if (ts.isStatement(current) && ts.isBlock(current.parent)) {
            for (const sibling of current.parent.statements) {
                if (sibling === current) break;
                earlier.push(sibling);
            }
        }
    }
    return earlier;
}

function directCalls(statement: ts.Statement): ts.CallExpression[] {
    const expressions = ts.isVariableStatement(statement)
        ? statement.declarationList.declarations.map(decl => decl.initializer)
        : ts.isExpressionStatement(statement) ? [statement.expression] : [];
    const calls: ts.CallExpression[] = [];
    for (const expr of expressions) {
        if (!expr) continue;
        const value = unwrap(expr);
        if (ts.isCallExpression(value)) calls.push(value);
        if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
            const assigned = unwrap(value.right);
            if (ts.isCallExpression(assigned)) calls.push(assigned);
        }
    }
    return calls;
}

function verifiesWebhook(statement: ts.Statement, resolve: Resolve): boolean {
    if (ts.isTryStatement(statement) && statement.catchClause && exits(statement.catchClause.block)) {
        return statement.tryBlock.statements.some(s => verifiesWebhook(s, resolve));
    }
    if (directCalls(statement).some(call => {
        const method = resolve(call.expression);
        const payload = call.arguments[0];
        return /\.webhooks\.constructEvent(?:Async)?$/.test(method) && !!payload && call.arguments.length >= 3 &&
            /^request\.(?:body|raw|rawBody)$/.test(resolve(payload)) &&
            (!method.endsWith("Async") || ts.isAwaitExpression(call.parent));
    })) return true;
    if (!ts.isIfStatement(statement) || !exits(statement.thenStatement)) return false;
    const test = unwrap(statement.expression);
    if (ts.isPrefixUnaryExpression(test) && test.operator === ts.SyntaxKind.ExclamationToken) {
        const condition = unwrap(test.operand);
        if (ts.isCallExpression(condition) && /(?:^|\.)(?:timingSafeEqual|verify(?:Webhook)?Signature)$/i.test(resolve(condition.expression))) {
            if (!/timingSafeEqual$/i.test(resolve(condition.expression))) return true;
            return condition.arguments.length === 2 &&
                condition.arguments.filter(arg => resolve(arg).includes("createHmac()")).length === 1;
        }
    }
    return ts.isBinaryExpression(test) && [ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(test.operatorToken.kind) &&
        [test.left, test.right].filter(expr => resolve(expr).includes("createHmac()")).length === 1;
}

function property(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
    for (const member of object.properties) {
        if (!member.name || !(ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) || member.name.text !== name) continue;
        if (ts.isPropertyAssignment(member)) return member.initializer;
        if (ts.isShorthandPropertyAssignment(member)) return member.name;
    }
}

const actor = /^(?:request\.(?:user|session|auth)|(?:auth|getSession|getServerSession|requireSession)\(\))(?:\.|$)/;
const ownershipField = /^(?:ownerId|userId|tenantId|organizationId|accountId)$/i;

function lookupParameter(call: ts.CallExpression, resolve: Resolve, route: Route): string | undefined {
    const method = resolve(call.expression).split(".").pop();
    const argument = call.arguments[0];
    if (!method || !argument) return;
    const parameter = (expr: ts.Expression) => {
        const value = resolve(expr);
        if (/^request\.params\.\w+$/.test(value)) return value;
        const query = /^request\.query\.(\w+)$/.exec(value);
        if (query && route.method === "ALL" && route.path.includes("[" + query[1] + "]")) return value;
    };
    if (method === "findById" || method === "findByPk") return parameter(argument);
    if (!/^(findUnique|findFirst|findOne|update|delete)$/.test(method) || !ts.isObjectLiteralExpression(argument)) return;
    const where = property(argument, "where") ?? argument;
    if (!ts.isObjectLiteralExpression(where)) return;
    for (const field of where.properties) {
        if (!field.name || !ts.isIdentifier(field.name)) continue;
        const value = property(where, field.name.text);
        if (value && ownershipField.test(field.name.text) && actor.test(resolve(value))) return;
    }
    const id = property(where, "id") ?? property(where, "_id");
    return id && parameter(id);
}

function ownershipGuard(statement: ts.Statement, id: string, resolve: Resolve): boolean {
    function checksRecord(call: ts.CallExpression) {
        return call.arguments.some(arg => resolve(arg) === id);
    }
    if (directCalls(statement).some(call => /(?:^|\.)(?:requireOwnership|assertOwnership|requireOwner)$/.test(resolve(call.expression)) && checksRecord(call))) return true;
    if (!ts.isIfStatement(statement) || !exits(statement.thenStatement)) return false;
    const test = unwrap(statement.expression);
    if (!ts.isPrefixUnaryExpression(test) || test.operator !== ts.SyntaxKind.ExclamationToken) return false;
    const check = unwrap(test.operand);
    return ts.isCallExpression(check) && /(?:^|\.)(?:isOwner|canAccessResource)$/.test(resolve(check.expression)) && checksRecord(check);
}

function sessionGuard(statement: ts.Statement, resolve: Resolve): boolean {
    if (directCalls(statement).some(call => /(?:^|\.)(?:requireAuth|requireSession)$/.test(resolve(call.expression)))) return true;
    if (!ts.isIfStatement(statement) || !exits(statement.thenStatement)) return false;
    const test = unwrap(statement.expression);
    return ts.isPrefixUnaryExpression(test) && test.operator === ts.SyntaxKind.ExclamationToken && actor.test(resolve(test.operand));
}

function immediateOwnerCheck(call: ts.CallExpression, resolve: Resolve): boolean {
    let current: ts.Node = call;
    while (ts.isAwaitExpression(current.parent) || ts.isParenthesizedExpression(current.parent)) current = current.parent;
    if (!ts.isVariableDeclaration(current.parent) || !ts.isIdentifier(current.parent.name)) return false;
    const record = current.parent.name.text;
    const statement = current.parent.parent.parent;
    if (!ts.isVariableStatement(statement) || !ts.isBlock(statement.parent)) return false;
    const siblings = statement.parent.statements;
    let index = siblings.indexOf(statement) + 1;
    const first = siblings[index];
    if (first && ts.isIfStatement(first) && !first.elseStatement && exits(first.thenStatement) && ts.isPrefixUnaryExpression(first.expression) &&
        first.expression.operator === ts.SyntaxKind.ExclamationToken && ts.isIdentifier(first.expression.operand) &&
        first.expression.operand.text === record) index++;
    const next = siblings[index];
    if (!next || !ts.isIfStatement(next) || !exits(next.thenStatement)) return false;
    function mismatchedOwner(test: ts.Expression): boolean {
        const condition = unwrap(test);
        if (!ts.isBinaryExpression(condition)) return false;
        if (condition.operatorToken.kind === ts.SyntaxKind.BarBarToken) return mismatchedOwner(condition.left) || mismatchedOwner(condition.right);
        if (condition.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken &&
            condition.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsToken) return false;
        return [[condition.left, condition.right], [condition.right, condition.left]].some(([field, identity]) =>
            ts.isPropertyAccessExpression(field) && ts.isIdentifier(field.expression) &&
            field.expression.text === record && ownershipField.test(field.name.text) && actor.test(resolve(identity)));
    }
    return mismatchedOwner(next.expression);
}

export function checkRoutes(file: ts.SourceFile, filePath: string): SecurityFinding[] {
    const findings: SecurityFinding[] = [];
    for (const route of routesIn(file)) {
        const body = route.handler.body;
        const [request, context] = route.handler.parameters;
        if (!request || !body) continue;
        const aliases = new Map<string, string>();
        bind(request.name, "request", aliases);
        if (context && route.next) bind(context.name, "request", aliases);
        const resolve = expressionResolver(aliases);
        const counts = new Map<string, number>();
        function report(node: ts.Node, id: string, title: string, detail: string, identity: string) {
            const ruleId = "thirdeye.routes." + id;
            const key = JSON.stringify([ruleId, filePath, route.method, route.path, identity]);
            const occurrence = counts.get(key) ?? 0;
            counts.set(key, occurrence + 1);
            findings.push(reviewFinding(file, node, ruleId, "thirdeye_auth", title, detail, key + occurrence));
        }

        const webhook = /(?:^|[/_.-])webhooks?(?:$|[/_.-])/i.test(route.path) && /^(post|all)$/i.test(route.method);
        let webhookReported = false;
        function checkField(node: ts.Node, value: string) {
            const field = /^request\.body\.(amount|price|role)$/.exec(value)?.[1];
            if (field) report(node, "request-body-" + field, "Review client-supplied " + field,
                "The route reads " + field + " from the request. Verify the server controls the value before using it for billing or access decisions.", field);
        }
        visit(body, node => {
            if (ts.isVariableDeclaration(node) && node.initializer) {
                const value = resolve(node.initializer);
                bind(node.name, value, aliases);
                if (ts.isObjectBindingPattern(node.name)) {
                    for (const element of node.name.elements) {
                        if (ts.isIdentifier(element.name)) checkField(element, aliases.get(element.name.text) ?? "");
                    }
                }
            }
            if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
                const parent = node.parent;
                if (!(ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)) {
                    checkField(node, resolve(node));
                }
            }
            if (webhook && !webhookReported && ts.isExpression(node) &&
                (resolve(node) === "request.body" || resolve(node) === "request.raw")) {
                // Capturing the payload before verification is normal. Inspect its subsequent use.
                let use: ts.Node = node;
                while (ts.isAwaitExpression(use.parent) || ts.isParenthesizedExpression(use.parent)) use = use.parent;
                const parent = use.parent;
                const capture = ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name);
                const verifierInput = ts.isCallExpression(parent) &&
                    /(?:\.webhooks\.constructEvent(?:Async)?|\.update|verify(?:Webhook)?Signature)$/.test(resolve(parent.expression));
                if (!capture && !verifierInput && !route.middleware.some(m => /^verify(?:Webhook)?Signature$/i.test(m)) &&
                    !priorStatements(node, body).some(stmt => verifiesWebhook(stmt, resolve))) {
                    report(node, "webhook-signature", "Review webhook signature verification",
                        "The handler consumes a webhook payload without a recognized preceding signature check. Verify the raw payload before processing the event.", "body");
                    webhookReported = true;
                }
            }
            if (!ts.isCallExpression(node)) return;
            const id = lookupParameter(node, resolve, route);
            if (!id) return;
            const operation = resolve(node.expression);
            const previous = priorStatements(node, body);
            if (/\.find/.test(operation) && immediateOwnerCheck(node, resolve)) return;
            if (previous.some(stmt => ownershipGuard(stmt, id, resolve)) ||
                route.middleware.some(m => /^(?:requireOwnership|authorizeResource|requireOwner)$/.test(m))) return;
            const authenticated = previous.some(stmt => sessionGuard(stmt, resolve)) ||
                route.middleware.some(m => /^(?:requireAuth|requireSession|authenticate|isAuthenticated)$/.test(m));
            if (authenticated) {
                report(node, "unscoped-object-access", "Review object ownership",
                    "An authenticated route selects a record by a caller-supplied ID. Verify the caller can access that record.", operation);
            } else {
                report(node, "missing-auth", "Review route authentication and object ownership",
                    "A route parameter selects a database record without a recognized local access check. Confirm the route, middleware or data layer enforces the intended access policy.", operation);
            }
        }, true);
    }
    return findings;
}
