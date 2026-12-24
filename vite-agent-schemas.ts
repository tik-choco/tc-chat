import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalJson } from "@tik-choco/mistlib-mcp/wire";
import { normalizePath, type Plugin } from "vite";
import { chatToolSchemas } from "./src/agentTools/schemas.ts";

export function precompileAgentSchemas(): Plugin {
  const require = createRequire(import.meta.url);
  const mcpDir = dirname(require.resolve("@tik-choco/mistlib-mcp/mcp"));
  const serverId = normalizePath(join(mcpDir, "server.js"));
  const schemaFile = join(mcpDir, "schema.js");
  // Resolve Ajv's generated CommonJS helper imports from the SDK's directory.
  const generatedId = normalizePath(join(mcpDir, "schema.generated.cjs"));

  return {
    name: "tc-chat:agent-schemas",
    apply: "build",
    enforce: "pre",
    resolveId(source, importer) {
      // The SDK compiles on registration and has no validator injection API.
      if (source === "./schema.js" && importer === serverId) return generatedId;
    },
    async load(id) {
      if (id !== generatedId) return;

      const sdkRequire = createRequire(schemaFile);
      const { Ajv2020 } = sdkRequire("ajv/dist/2020.js");
      const standaloneCode = sdkRequire("ajv/dist/standalone/index.js").default;
      const { compileSchema } = await import(pathToFileURL(schemaFile).href);
      const ajv = new Ajv2020({
        strict: true, validateFormats: false, allErrors: false, addUsedSchema: false,
        code: { source: true },
      });
      for (const [name, schema] of Object.entries(chatToolSchemas)) {
        compileSchema(schema); // Keep the SDK's schema restrictions at build time.
        ajv.addSchema(schema, name);
      }

      const validators = Object.entries(chatToolSchemas).map(([name, schema]) =>
        `[${JSON.stringify(canonicalJson(schema))}, exports.${name}]`,
      );
      return `${standaloneCode(ajv)}
const { canonicalJson } = require("../wire/json.js");
const validators = new Map([${validators.join(",\n")}]);
exports.compileSchema = function (schema) {
  const validate = validators.get(canonicalJson(schema));
  if (!validate) throw new TypeError("No precompiled validator for tool schema");
  return validate;
};`;
    },
  };
}
