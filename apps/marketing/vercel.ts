import type { VercelConfig } from "@vercel/config/v1";

export const config: VercelConfig = {
  // Only pushes to main deploy (to production). Other branches create no deployment: each one
  // used a slot of the Hobby plan's 100 deployments a day, even when the build was skipped.
  // A branch matching both rules deploys, so main still deploys under "**".
  git: {
    deploymentEnabled: {
      "**": false,
      main: true,
    },
  },
  installCommand: "npm install -g vite-plus && vp install --filter '@cadsense/marketing...'",
  buildCommand: "vp run --filter @cadsense/marketing build",
  outputDirectory: "dist",
};
