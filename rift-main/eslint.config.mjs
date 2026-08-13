import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Honour the `_` prefix as "intentionally unused" — standard JS/TS
  // convention. Without this override, `function f(_request) {}` warns
  // even though the underscore is the agreed-upon marker for "I know,
  // I need this parameter for the signature but don't use the value".
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // External projects with their own build tooling. Each has its own
    // eslint config + CI; including them here doubles up the diagnostics
    // and (for enclave-wallet/web/dist) pulls in 1000s of warnings from
    // minified build artifacts that nobody should be looking at.
    "worker/**",
    "wallet-agent/**",
    "enclave-wallet/**",
    "node/**",
    // One-off operational scripts (CommonJS, not part of Next.js app)
    "scripts/**",
  ]),
]);

export default eslintConfig;
