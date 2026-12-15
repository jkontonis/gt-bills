import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  globalIgnores([
    "node_modules/**",
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
  {
    // A leading underscore says "taken on purpose and not used": a parameter a callback must accept, or a field
    // pulled out of an object so that the rest can be passed on. Anything else unused is still reported.
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          args: "after-used",
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
      // Three of the rules eslint-config-next 16 brought in with React's hooks plugin (version 7) are written for code
      // the React Compiler rewrites, which this app does not use. What they report here is ordinary React: a dialog
      // that clears its fields in an effect when it opens, a scroll position set through a ref a screen passes down,
      // the time read once in a server page. Changing those to please the rules would change how the screens behave
      // for no gain, so the three are off; every other hooks rule stays on.
      "react-hooks/set-state-in-effect": "off",
      "react-hooks/immutability": "off",
      "react-hooks/purity": "off",
    },
  },
]);

export default eslintConfig;
