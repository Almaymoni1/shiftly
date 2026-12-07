// Declarations for libraries that cannot be installed in this sandbox, written to match the
// real libraries' public signatures (pg 8, NestJS 11, BullMQ 5, ioredis 5) for the parts we use.
// They let tsc check our code across files; they are not a substitute for the real packages.
declare module 'pg' {
  namespace pg {
    interface QueryResult<R = any> { rows: R[]; rowCount: number | null }
    interface PoolClient { query<R = any>(text: string, values?: unknown[]): Promise<QueryResult<R>>; release(err?: Error | boolean): void }
    interface PoolConfig { connectionString?: string; max?: number; idleTimeoutMillis?: number; statement_timeout?: number; application_name?: string }
    class Pool { constructor(c?: PoolConfig); connect(): Promise<PoolClient>; end(): Promise<void> }
    const types: { setTypeParser(oid: number, fn: (v: string) => unknown): void };
    class Client { constructor(c?: { connectionString?: string }); connect(): Promise<void>; query<R = any>(text: string, values?: unknown[]): Promise<QueryResult<R>>; end(): Promise<void> }
  }
  const pg: { Pool: typeof pg.Pool; Client: typeof pg.Client; types: { setTypeParser(oid: number, fn: (v: string) => unknown): void } };
  export default pg;
}
declare module '@nestjs/common' {
  export interface ExecutionContext { getHandler(): Function; getClass(): Function; switchToHttp(): { getRequest<T = any>(): T; getResponse<T = any>(): T } }
  export interface CanActivate { canActivate(c: ExecutionContext): boolean | Promise<boolean> }
  export interface PipeTransform<T = any, R = any> { transform(value: T, metadata?: unknown): R }
  export interface OnModuleDestroy { onModuleDestroy(): any }
  export type Provider = Function | { provide: unknown; useFactory?: (...a: any[]) => unknown; useClass?: Function; useValue?: unknown; inject?: unknown[] };
  export class HttpException extends Error { constructor(response: string | object, status: number) }
  export class BadRequestException extends HttpException { constructor(r?: string | object) }
  export class UnauthorizedException extends HttpException { constructor(r?: string | object) }
  export class ForbiddenException extends HttpException { constructor(r?: string | object) }
  export class NotFoundException extends HttpException { constructor(r?: string | object) }
  export class ConflictException extends HttpException { constructor(r?: string | object) }
  export class UnprocessableEntityException extends HttpException { constructor(r?: string | object) }
  export enum HttpStatus { CONFLICT = 409, TOO_MANY_REQUESTS = 429 }
  export class Logger { constructor(ctx?: string); log(m: string): void; error(m: string): void; warn(m: string): void }
  export class ParseUUIDPipe {} export class ParseIntPipe {}
  type D = (...a: any[]) => any;
  export const Injectable: (...a: any[]) => ClassDecorator; export const Inject: (t: unknown) => ParameterDecorator & PropertyDecorator;
  export const Module: (m: object) => ClassDecorator; export const Controller: (p?: string) => ClassDecorator;
  export const Get: (p?: string) => MethodDecorator; export const Post: (p?: string) => MethodDecorator;
  export const Patch: (p?: string) => MethodDecorator; export const Delete: (p?: string) => MethodDecorator;
  export const HttpCode: (c: number) => MethodDecorator; export const SetMetadata: (k: string, v: unknown) => D;
  export const Body: (...p: unknown[]) => ParameterDecorator; export const Query: (...p: unknown[]) => ParameterDecorator;
  export const Param: (...p: unknown[]) => ParameterDecorator; export const Req: () => ParameterDecorator; export const Res: (o?: object) => ParameterDecorator;
  export function createParamDecorator<T = any>(fn: (data: T, ctx: ExecutionContext) => unknown): (data?: T) => ParameterDecorator;
}
declare module '@nestjs/core' {
  export class Reflector { getAllAndOverride<T = any>(key: string, targets: Function[]): T }
  export const NestFactory: { create<T = any>(m: unknown, a?: unknown): Promise<T>; createApplicationContext(m: unknown): Promise<{ get<T = any>(t: unknown): T; close(): Promise<void> }> };
  export const APP_GUARD: string;
}
declare module '@nestjs/throttler' { export const Throttle: (o: object) => MethodDecorator; export const ThrottlerGuard: Function; export const ThrottlerModule: { forRoot(o: unknown): unknown } }
declare module '@nestjs/swagger' { export const SwaggerModule: any; export const DocumentBuilder: any }
declare module '@nestjs/platform-fastify' { export const FastifyAdapter: any; export type NestFastifyApplication = any }
declare module '@fastify/helmet' { const x: any; export default x }
declare module '@fastify/cookie' { const x: any; export default x }
declare module '@fastify/multipart' { const x: any; export default x }
declare module 'fastify' { export type FastifyRequest = any; export type FastifyReply = any }
declare module 'reflect-metadata';
declare module 'bullmq' {
  export class Queue<T = any> { constructor(name: string, o?: object); add(name: string, data: T, opts?: object): Promise<unknown> }
  export class Worker<T = any> { constructor(name: string, fn: (job: { data: T }) => Promise<unknown>, o?: object); close(): Promise<void> }
}
declare module 'ioredis' {
  export class Redis { constructor(url?: string, o?: object); set(k: string, v: string, mode?: 'EX', s?: number): Promise<'OK'>; getdel(k: string): Promise<string | null>; duplicate(): Redis }
}
declare module 'exceljs' { const ExcelJS: any; export default ExcelJS }
declare module 'xlsx';
declare module 'argon2' { export const argon2id: number; export function hash(p: string, o?: object): Promise<string>; export function verify(h: string, p: string): Promise<boolean> }
declare module '@aws-sdk/client-s3' { export class S3Client { constructor(o: object); send(c: unknown): Promise<any> } export const PutObjectCommand: any; export const GetObjectCommand: any; export const DeleteObjectCommand: any }
declare module '@aws-sdk/s3-request-presigner' { export function getSignedUrl(c: unknown, cmd: unknown, o: object): Promise<string> }
