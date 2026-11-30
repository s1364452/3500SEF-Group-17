import 'dotenv/config';

const env = process.env;
const isTest = env.NODE_ENV === 'test';

export const config = {
  port: Number(env.PORT || 3500),
  isTest,
  sessionTtlHours: Number(env.SESSION_TTL_HOURS || 12),
  cookieSecure: env.COOKIE_SECURE === 'true',
  demoPassword: env.DEMO_PASSWORD || 'Demo@1234',
  allowDemoReset: env.ALLOW_DEMO_RESET !== 'false',
  db: {
    host: env.DB_HOST || '127.0.0.1',
    port: Number(env.DB_PORT || 3306),
    user: env.DB_USER || 'lms',
    password: env.DB_PASSWORD ?? 'lms_dev_password',
    database: isTest ? (env.DB_NAME_TEST || 'lms_test') : (env.DB_NAME || 'lms'),
  },
};
