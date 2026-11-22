import pino from 'pino';

export const logger = pino({
  level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
  // Provider SDK errors can carry request configuration. Keep credentials and
  // session data out of managed logs even when an upstream call fails.
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'error.config.headers.authorization',
      'error.config.headers.Authorization',
      'err.config.headers.authorization',
      'err.config.headers.Authorization',
      'error.config.data',
      'err.config.data',
    ],
    censor: '[REDACTED]',
  },
  transport: process.env.NODE_ENV === 'production'
    ? undefined
    : {
        target: 'pino-pretty',
        options: {
          colorize: true,
        },
      },
});
