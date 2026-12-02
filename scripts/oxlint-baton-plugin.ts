import { ADAPTER_IDS } from "#src/types";

const TARGETS = new Set<string>(ADAPTER_IDS);
const COMPARISONS = new Set(["===", "!==", "==", "!="]);

type AstNode = {
  type: string;
  operator?: string;
  value?: unknown;
  left?: AstNode;
  right?: AstNode;
  test?: AstNode | null;
  expressions?: unknown[];
  quasis?: { value?: { cooked?: string | null; raw?: string } }[];
};

type ReportContext = {
  report(descriptor: { node: AstNode; message: string }): void;
};

function targetLiteral(node: AstNode | null | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "Literal" && typeof node.value === "string" && TARGETS.has(node.value)) {
    return node.value;
  }
  if (
    node.type === "TemplateLiteral" &&
    (node.expressions?.length ?? 0) === 0 &&
    node.quasis?.length === 1
  ) {
    const text = node.quasis[0]?.value?.cooked ?? node.quasis[0]?.value?.raw;
    if (text && TARGETS.has(text)) return text;
  }
  return undefined;
}

function reportTarget(context: ReportContext, node: AstNode, id: string): void {
  context.report({
    node,
    message: `Do not branch on target literal "${id}". Use adapter capabilities.`,
  });
}

const noPerTargetBranch = {
  create(context: ReportContext) {
    return {
      BinaryExpression(node: AstNode) {
        if (!node.operator || !COMPARISONS.has(node.operator)) return;
        const id = targetLiteral(node.left) ?? targetLiteral(node.right);
        if (id) reportTarget(context, node, id);
      },
      SwitchCase(node: AstNode) {
        const id = targetLiteral(node.test);
        if (id) reportTarget(context, node, id);
      },
    };
  },
};

export default {
  meta: { name: "baton" },
  rules: { "no-per-target-branch": noPerTargetBranch },
};
