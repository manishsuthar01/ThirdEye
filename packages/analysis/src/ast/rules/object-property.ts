import ts from "typescript";

export function literalProperty(object: ts.ObjectLiteralExpression, key: string): ts.Expression | undefined {
    // A later spread or computed name can override the earlier literal.
    for (let i = object.properties.length - 1; i >= 0; i--) {
        const field = object.properties[i];
        if (ts.isSpreadAssignment(field) || ts.isComputedPropertyName(field.name)) return;
        if ((ts.isIdentifier(field.name) || ts.isStringLiteralLike(field.name)) && field.name.text === key) {
            return ts.isPropertyAssignment(field) ? field.initializer : undefined;
        }
    }
}
