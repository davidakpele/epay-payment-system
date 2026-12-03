import pino from 'pino';

/**
 * Port of the Java logging setup (LoggingAutoConfiguration + logback).
 * JSON logs in production, pretty in development.
 */
export const logger = pino({
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'production' ? 'info' : 'debug'),
  base: { service: 'epay-node', instance: process.env.INSTANCE_ID ?? 'unknown' },
  ...(process.env.NODE_ENV === 'production' ? {} : { transport: { target: 'pino-pretty' } }),
});
