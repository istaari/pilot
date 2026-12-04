import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, URL } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

// Dependency directions from the building block view in docs/architecture.md.
const DEPENDENCIES = {
  "agent-runtime": [],
  orchestrator: [],
  providers: ["agent-runtime"],
  "coding-agent": ["agent-runtime"],
  cli: ["coding-agent", "orchestrator", "providers", "agent-runtime"],
};

function workspace(file) {
  const [group, name, folder] = relative(ROOT, file).split(sep);
  return group === "apps" || group === "packages"
    ? { name, folder }
    : undefined;
}

function namedImportViolation(from, name, subpath, node) {
  if (subpath.length) {
    return "public";
  }
  if (from.name === name) {
    return;
  }
  if (!DEPENDENCIES[from.name]?.includes(name)) {
    return "forbidden";
  }
  // With verbatimModuleSyntax, inline type specifiers can emit an empty runtime import.
  const typeOnly =
    node.type === "TSImportType" ||
    node.importKind === "type" ||
    node.exportKind === "type" ||
    node.parent?.importKind === "type";
  if (
    from.folder === "src" &&
    ["cli", "providers"].includes(from.name) &&
    name === "agent-runtime" &&
    !typeOnly
  ) {
    return "types";
  }
}

export const workspaceBoundaries = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      forbidden: "{{from}} cannot depend on {{to}}.",
      public: "Import {{to}} through its public package entry point.",
      types: "Use a type-only import or export from {{to}} in {{from}}.",
    },
  },
  create(context) {
    const from = workspace(context.filename);
    if (!from) {
      return {};
    }
    function check(node) {
      const source = node.source ?? node.expression ?? node.arguments?.[0];
      const specifier =
        source?.type === "TemplateLiteral" && source.expressions.length === 0
          ? source.quasis[0].value.cooked
          : source?.value;
      if (typeof specifier !== "string") {
        return;
      }
      let to, messageId;
      if (specifier.startsWith("@pilot/")) {
        const [, name, ...subpath] = specifier.split("/");
        to = name;
        messageId = namedImportViolation(from, name, subpath, node);
      } else if (specifier.startsWith(".") || isAbsolute(specifier)) {
        to = workspace(resolve(dirname(context.filename), specifier))?.name;
        if (to && to !== from.name) {
          messageId = "public";
        }
      }
      if (messageId) {
        context.report({
          node: source,
          messageId,
          data: { from: from.name, to: "@pilot/" + to },
        });
      }
    }
    return {
      ImportDeclaration: check,
      ExportNamedDeclaration: check,
      ExportAllDeclaration: check,
      ImportExpression: check,
      TSImportType: check,
      TSExternalModuleReference: check,
      "CallExpression[callee.name='require']": check,
    };
  },
};
