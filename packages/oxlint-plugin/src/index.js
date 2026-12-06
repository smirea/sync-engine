function isRawStorageObject(node) {
  if (!node) return false;
  if (node.type === "Identifier") {
    return node.name === "storage" || node.name === "rawStorage";
  }
  if (node.type === "MemberExpression" && !node.computed && node.property?.type === "Identifier") {
    return node.property.name === "storage";
  }
  return false;
}

function isContextStorage(node) {
  if (!node || node.type !== "MemberExpression" || node.computed) return false;
  if (node.property?.type !== "Identifier" || node.property.name !== "storage") return false;
  const obj = node.object;
  if (!obj) return false;
  if (obj.type === "Identifier") {
    return obj.name === "ctx" || obj.name === "state";
  }
  if (
    obj.type === "MemberExpression" &&
    !obj.computed &&
    obj.object?.type === "ThisExpression" &&
    obj.property?.type === "Identifier"
  ) {
    return obj.property.name === "ctx" || obj.property.name === "state";
  }
  return false;
}

function isPropertyNamed(node, name) {
  if (!node) return false;
  if (!node.computed && node.property?.type === "Identifier") return node.property.name === name;
  if (node.computed && node.property?.type === "Literal") return node.property.value === name;
  return false;
}

function isTestFile(filename) {
  return /(?:^|[/\\])(?:__tests__|tests?)[/\\]|\.test\.|\.spec\./i.test(filename ?? "");
}

const noRawDoSql = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow direct access to Durable Object storage.sql outside the metered storage adapter.",
    },
    schema: [],
  },
  create(context) {
    if (isTestFile(context.filename)) return {};
    return {
      MemberExpression(node) {
        if (!isPropertyNamed(node, "sql")) return;
        if (!isRawStorageObject(node.object)) return;
        context.report({
          node,
          message:
            "Do not access Durable Object `storage.sql` directly. Route SQL through `meteredStorage` + `durableDriver` or `drizzle(metered.storage)` so quota metering and circuit-breaking cannot be bypassed.",
        });
      },
    };
  },
};

const noUnmeteredDriver = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow passing raw Durable Object ctx.storage directly into durableDriver() or drizzle().",
    },
    schema: [],
  },
  create(context) {
    if (isTestFile(context.filename)) return {};
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (callee?.type !== "Identifier") return;
        if (callee.name !== "durableDriver" && callee.name !== "drizzle") return;
        const firstArg = node.arguments?.[0];
        const unwrapped =
          firstArg?.type === "TSAsExpression" || firstArg?.type === "TSTypeAssertion"
            ? firstArg.expression
            : firstArg;
        if (!isContextStorage(unwrapped)) return;
        context.report({
          node,
          message: `Do not pass raw Durable Object storage directly to \`${callee.name}()\`. Wrap \`ctx.storage\` with \`meteredStorage()\` (or use \`SpaceObject\`'s \`this.driver\` / \`this.storage\`) so all SQL shares one quota meter.`,
        });
      },
    };
  },
};

const plugin = {
  meta: {
    name: "sync-engine",
  },
  rules: {
    "no-raw-do-sql": noRawDoSql,
    "no-unmetered-driver": noUnmeteredDriver,
  },
};

export default plugin;
