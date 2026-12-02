import { defineConfig } from "oxlint";

const CONCRETE_ADAPTERS = [
  "#src/adapters/agy",
  "#src/adapters/claude",
  "#src/adapters/codex",
  "#src/adapters/cursor",
  "#src/adapters/kimi",
];

const NO_PARENT_RELATIVE_PATTERN = {
  group: ["../*"],
  message: "Use #src/ subpath imports instead of relative ../ imports.",
};

export default defineConfig({
  options: {
    typeAware: true,
  },
  ignorePatterns: [
    "dist/**",
    ".coverage/**",
    ".worktrees/**",
    ".worktree/**",
    "node_modules/**",
    "test/fixtures/**",
    "test/tmp-*/**",
  ],
  plugins: ["typescript", "import", "oxc", "node"],
  categories: {
    correctness: "error",
  },
  rules: {
    eqeqeq: ["error", "always", { null: "ignore" }],
    "no-empty": ["error", { allowEmptyCatch: false }],
    "no-unused-vars": [
      "error",
      {
        argsIgnorePattern: "^_",
        varsIgnorePattern: "^_",
        ignoreRestSiblings: true,
      },
    ],
    "no-restricted-imports": [
      "error",
      {
        patterns: [NO_PARENT_RELATIVE_PATTERN],
      },
    ],
    "max-lines": ["warn", { max: 400, skipBlankLines: true, skipComments: true }],
    "typescript/no-explicit-any": "error",
    "typescript/no-floating-promises": "error",
    "typescript/no-misused-promises": "error",
    "typescript/ban-ts-comment": "error",
    "typescript/consistent-type-assertions": "error",
    "import/no-cycle": ["error", { ignoreTypes: true }],
    "import/no-default-export": "error",
  },
  overrides: [
    {
      files: ["*.config.ts"],
      rules: {
        "import/no-default-export": "off",
      },
    },
    {
      files: ["src/cli.ts", "src/mcp.ts", "scripts/**/*.ts"],
      rules: {
        "no-restricted-properties": [
          "error",
          {
            object: "process",
            property: "exit",
            message: "Use process.exitCode instead of process.exit().",
          },
        ],
      },
    },
    {
      files: ["test/**/*.ts"],
      rules: {
        "max-lines": "off",
        "typescript/no-floating-promises": [
          "error",
          {
            allowForKnownSafeCalls: [
              {
                from: "package",
                name: ["test", "describe", "it", "before", "after", "beforeEach", "afterEach"],
                package: "node:test",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["src/shared/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              NO_PARENT_RELATIVE_PATTERN,
              {
                group: [
                  "#src/adapters/*",
                  "#src/git/*",
                  "#src/rules/*",
                  "#src/core/*",
                  "#src/install/*",
                  "#src/cli",
                  "#src/mcp",
                  "#src/types",
                ],
                message:
                  "src/shared/ is the lowest utility layer and must not import business layers.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["src/types.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              NO_PARENT_RELATIVE_PATTERN,
              {
                group: ["#src/*", "./*"],
                message: "src/types.ts must remain a leaf module with no internal dependencies.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["src/adapters/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              NO_PARENT_RELATIVE_PATTERN,
              {
                group: [
                  "#src/core/*",
                  "#src/install/*",
                  "#src/git/*",
                  "#src/rules/*",
                  "#src/cli",
                  "#src/mcp",
                ],
                message: "src/adapters/ must not import orchestration or higher layers.",
              },
            ],
          },
        ],
      },
    },
    {
      files: [
        "src/core/**/*.ts",
        "src/git/**/*.ts",
        "src/rules/**/*.ts",
        "src/install/**/*.ts",
        "src/cli.ts",
        "src/mcp.ts",
      ],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: CONCRETE_ADAPTERS.map((name) => ({
              name,
              message:
                "Import adapters via #src/adapters/index or #src/adapters/common, not concrete adapter modules.",
            })),
            patterns: [NO_PARENT_RELATIVE_PATTERN],
          },
        ],
      },
    },
    // Temporary exception E1 (CONSTRAINTS.md, expires 2026-12-31): legacy JSON stream `any` in 4 adapters.
    {
      files: [
        "src/adapters/agy.ts",
        "src/adapters/claude.ts",
        "src/adapters/cursor.ts",
        "src/adapters/kimi.ts",
      ],
      rules: {
        "typescript/no-explicit-any": "off",
      },
    },
    // Temporary exception E2 (CONSTRAINTS.md, expires 2026-12-31): legacy direct import of resolveCursorModelArg.
    {
      files: ["src/core/tasks.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: CONCRETE_ADAPTERS.filter((name) => name !== "#src/adapters/cursor").map(
              (name) => ({
                name,
                message:
                  "Import adapters via #src/adapters/index or #src/adapters/common, not concrete adapter modules.",
              }),
            ),
            patterns: [NO_PARENT_RELATIVE_PATTERN],
          },
        ],
      },
    },
  ],
});
