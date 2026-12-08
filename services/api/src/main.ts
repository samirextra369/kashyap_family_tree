import { NestExpressApplication } from '@nestjs/platform-express';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { cookieOriginMiddleware } from './security/cookie-origin.middleware';
import { ValidationPipe, Logger } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { loadAppConfig } from './platform/config/app-config';
import { processRole } from './platform/runtime/process-role';
import { applyHttpSecurity } from './platform/security/http-security';

async function bootstrap() {
  const logger = new Logger('Bootstrap');
  if (processRole() === 'worker') {
    throw new Error('ROLE=worker must start main.worker.js, not the HTTP server');
  }
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const appConfig = loadAppConfig();
  applyHttpSecurity(app, appConfig);
  app.enableShutdownHooks(['SIGINT', 'SIGTERM']);
  app.useBodyParser('json', { limit: '16mb' });

  const defaultOrigins = [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:3001',
    'http://127.0.0.1:3001',
    'http://localhost:3002',
    'http://127.0.0.1:3002',
  ];

  const allowedOrigins = appConfig.corsOrigins ?? defaultOrigins;

  const isOriginAllowed = (origin: string | undefined): boolean => {
    if (!origin) return true; // Non-browser / server-to-server
    if (allowedOrigins.includes(origin)) return true;
    if (process.env.NODE_ENV !== 'production') {
      // In dev and test environments, allow any localhost or 127.0.0.1 port
      if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
        return true;
      }
    }
    return false;
  };

  // Reject cookie mutations before CORS can turn an untrusted origin into a generic error.
  app.use(cookieOriginMiddleware(isOriginAllowed));

  app.enableCors({
    origin: (origin, callback) => {
      if (isOriginAllowed(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`Origin ${origin} is not allowed by CORS`), false);
    },
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
    credentials: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  // OpenAPI Documentation per ADR-007
  const config = new DocumentBuilder()
    .setTitle('Nepali Bansawali API')
    .setDescription('Official REST API specification for Nepali Bansawali Platform')
    .setVersion('1.0.0')
    .addBearerAuth()
    .build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api/docs', app, document);

  const port = appConfig.port;
  await app.listen(port);
  logger.log(`🚀 Nepali Bansawali API running on port ${port} (role=${appConfig.role}; Swagger docs at /api/docs)`);
}
bootstrap();
