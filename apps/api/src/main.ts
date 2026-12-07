import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from '@fastify/helmet';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import { UPLOAD_LIMITS } from '@shiftly/shared';
import { AppModule } from './app.module.ts';
import { loadConfig } from './config.ts';

async function bootstrap() {
  const config = loadConfig();
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter({
    // Trust exactly TRUST_PROXY_HOPS proxies (0 = none): hop 0 is the closest one, so a client
    // can't add its own X-Forwarded-For entries to fake its address.
    trustProxy: (_address: string, hop: number) => hop < config.TRUST_PROXY_HOPS,
    bodyLimit: 1024 * 1024,        // JSON bodies; uploads have their own limit below
    logger: {
      redact: ['req.headers.authorization', 'req.headers.cookie', 'req.body.password', 'req.body.refreshToken'],
      // PDPL: query strings carry search terms (names, phone numbers) — log the path only.
      serializers: {
        req: (req: { method: string; url: string; id?: string }) => ({ method: req.method, url: req.url.split('?')[0], reqId: req.id }),
      },
    },
  }));

  await app.register(helmet, {
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },   // the API serves JSON only
    hsts: { maxAge: 63072000, includeSubDomains: true, preload: true },
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'no-referrer' },
    crossOriginResourcePolicy: { policy: 'same-site' },
  });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: UPLOAD_LIMITS.maxBytes, files: 1, fields: 5 } });
  app.enableCors({
    origin: [config.WEB_ORIGIN],
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    allowedHeaders: ['authorization', 'content-type', 'x-request-id', 'x-device-id', 'x-device-label', 'x-client', 'accept-language'],
  });

  if (config.NODE_ENV !== 'production') {
    const doc = SwaggerModule.createDocument(app, new DocumentBuilder()
      .setTitle('Shiftly API').setVersion('0.1').addBearerAuth().build());
    // JSON spec only (import it into Swagger UI / Postman). Serving the Swagger UI would need
    // @fastify/static, a static-file server we don't otherwise want in the API (it also carried a
    // high-severity advisory at the time of writing).
    app.getHttpAdapter().getInstance().get('/docs-json', async () => doc);
  }

  app.enableShutdownHooks();
  await app.listen(config.PORT, '0.0.0.0');
}

bootstrap();
