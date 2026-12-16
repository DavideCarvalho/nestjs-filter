import 'reflect-metadata';
import { FilterExceptionFilter } from '@dudousxd/nestjs-filter';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { type AppDatabase, DRIZZLE } from '../src/database.module.js';
import { posts, users } from '../src/schema.js';

describe('drizzle example app — error / security paths (e2e)', () => {
  let app: NestExpressApplication;
  let db: AppDatabase;

  beforeEach(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication<NestExpressApplication>();
    // Express 5 requires extended query parser for bracket notation
    (app.getHttpAdapter().getInstance() as any).set('query parser', 'extended');
    app.useGlobalFilters(new FilterExceptionFilter());
    await app.init();

    db = mod.get(DRIZZLE);
    const insertUser = (values: typeof users.$inferInsert) =>
      db.insert(users).values(values).returning().get();

    const alice = insertUser({ name: 'Alice', age: 30, role: 'admin', active: true });
    const _bob = insertUser({ name: 'Bob', age: 25, role: 'user', active: true });
    insertUser({ name: 'Charlie', age: 35, role: 'moderator', active: false });
    const _diana = insertUser({ name: 'Diana', age: 22, role: 'user', active: true });

    db.insert(posts)
      .values([
        { title: 'GraphQL Tips', status: 'published', authorId: alice.id },
        { title: 'Draft Post', status: 'draft', authorId: alice.id },
      ])
      .run();
  });

  afterEach(async () => {
    await app.close();
  });

  // 46. GET with validation error
  it('returns 400 for invalid minAge value (not a number)', async () => {
    const res = await request(app.getHttpServer()).get('/users?filter[minAge]=notanumber');
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Filter input validation failed.');
    expect(Array.isArray(res.body.errors)).toBe(true);
    expect(res.body.errors.length).toBeGreaterThan(0);
  });

  // 47. GET with unknown filter param
  it('ignores unknown query parameters and returns all results', async () => {
    const res = await request(app.getHttpServer()).get(
      '/users?filter[foobar]=123&filter[unknownParam]=xyz',
    );
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(4);
  });

  // 48. POST with invalid JSON body
  it('returns 400 for malformed JSON body', async () => {
    const res = await request(app.getHttpServer())
      .post('/users/search')
      .set('Content-Type', 'application/json')
      .send('{ invalid json }');
    expect(res.status).toBe(400);
  });

  // 51. Very large input
  it('handles many query params without error', async () => {
    const params = new URLSearchParams();
    params.set('filter[name]', 'Alice');
    for (let i = 0; i < 50; i++) {
      params.set(`filter[param${i}]`, `value${i}`);
    }

    const res = await request(app.getHttpServer()).get(`/users?${params.toString()}`);
    expect(res.status).toBe(200);
    expect(res.body.map((r: { name: string }) => r.name)).toEqual(['Alice']);
  });

  // 52. SQL injection attempt
  it('SQL injection attempt is safely parameterized', async () => {
    const res = await request(app.getHttpServer()).get(
      "/users?filter[name]='; DROP TABLE users; --",
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  // Verify table intact after SQL injection
  it('table is intact after SQL injection attempt', async () => {
    await request(app.getHttpServer()).get("/users?filter[name]='; DROP TABLE users; --");
    const res = await request(app.getHttpServer()).get('/users');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(4);
  });

  // 53. XSS attempt
  it('XSS attempt is treated as literal string', async () => {
    const res = await request(app.getHttpServer()).get(
      '/users?filter[name]=<script>alert(1)</script>',
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  // Validation error response doesn't leak sensitive fields
  it('validation error response does not include target or value', async () => {
    const res = await request(app.getHttpServer()).get('/users?filter[minAge]=notanumber');
    expect(res.status).toBe(400);
    for (const err of res.body.errors) {
      expect(err).not.toHaveProperty('target');
      expect(err).not.toHaveProperty('value');
    }
  });

  // Empty string param is stripped
  it('empty string query param is stripped and returns all results', async () => {
    const res = await request(app.getHttpServer()).get('/users?filter[name]=');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(4);
  });

  // "null" string in query param
  it('handles "null" string in query param as literal', async () => {
    const res = await request(app.getHttpServer()).get('/users?filter[name]=null');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  // Repeated query params — Express parses as array, may trigger validation or pass through
  it('handles repeated query params without server error', async () => {
    const res = await request(app.getHttpServer()).get(
      '/users?filter[role]=admin&filter[role]=user',
    );
    // Express turns repeated params into an array, which may cause validation failure (400)
    // or may pass through — either way it should not be 500
    expect(res.status).toBeLessThan(500);
  });

  // 50. Concurrent requests (ALS isolation)
  it('concurrent requests with different filters return correct results', async () => {
    // Listen once first: given an unbound server, supertest calls listen(0) per request, and two
    // concurrent listen() calls on one server reset a connection on Node 26.
    const server = app.getHttpServer();
    if (!server.listening) await new Promise<void>((resolve) => server.listen(0, resolve));
    const [res1, res2] = await Promise.all([
      request(server).get('/users?filter[role]=admin'),
      request(server).get('/users?filter[role]=user'),
    ]);

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);

    const names1 = res1.body.map((r: { name: string }) => r.name);
    const names2 = res2.body.map((r: { name: string }) => r.name).sort();

    expect(names1).toEqual(['Alice']);
    expect(names2).toEqual(['Bob', 'Diana']);
  });

  // POST with empty body
  it('POST with empty body returns all results', async () => {
    const res = await request(app.getHttpServer()).post('/users/search').send({});
    expect(res.status).toBe(201);
    expect(res.body).toHaveLength(4);
  });

  // POST with no body
  it('POST with no body does not crash', async () => {
    const res = await request(app.getHttpServer())
      .post('/users/search')
      .set('Content-Type', 'application/json')
      .send('');
    expect([200, 201, 400]).toContain(res.status);
  });

  // Very long filter value
  it('handles very long filter value', async () => {
    const longName = 'A'.repeat(1000);
    const res = await request(app.getHttpServer()).get(`/users?filter[name]=${longName}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  // Special URL characters in filter value
  it('handles special URL-encoded characters in filter values', async () => {
    const res = await request(app.getHttpServer()).get(
      `/users?filter[name]=${encodeURIComponent('Alice & Bob')}`,
    );
    expect(res.status).toBe(200);
    // No user has literal "Alice & Bob" name
    expect(res.body).toEqual([]);
  });
});
