/**
 * Minimum env for modules that import src/env.ts, which validates at import
 * time and process.exit(1)s on a bad config. That fail-fast is deliberate in
 * production — a misconfigured deploy must die at startup, not at 2am — so
 * tests supply a valid config rather than weakening the check.
 *
 * Nothing here connects to anything: no test may touch a real database or the
 * shared plomtts GPU.
 */
process.env.DATABASE_URL ??= "postgresql://test:test@127.0.0.1:5432/test";
process.env.NODE_ENV = "test";
process.env.LOG_LEVEL ??= "silent";
process.env.PUBLIC_URL ??= "https://ttv.test";
