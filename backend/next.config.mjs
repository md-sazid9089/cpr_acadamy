const nextConfig = {
  agentRules: false,
  // The Docker image runs the standalone server; Vercel packages the app its own way.
  ...(process.env.VERCEL ? {} : { output: 'standalone' }),
  poweredByHeader: false,
  // Keep the packages used by the unbundled migration/admin/worker scripts
  // available in the standalone Docker runtime too.
  serverExternalPackages: ['pg', '@electric-sql/pglite', 'zod', 'cloudinary'],
  outputFileTracingIncludes: { '/*': ['./migrations/**/*.sql', './migrations/**/*.js'] },
};

export default nextConfig;
