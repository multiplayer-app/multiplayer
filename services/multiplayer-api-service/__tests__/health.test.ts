import request from 'supertest'
import { app } from '../src/app'
import { API_PREFIX } from '../src/config'

describe('GET /healthz', () => {
  test('should return 200', async () => {
    await request(app)
      .get(`${API_PREFIX}/healthz`)
      .set('Accept', 'text/html; charset=UTF-8')
      .expect('Content-Type', /text/)
      .expect('Content-Length', '2')
      .expect(200)
  })
})

describe('CORS preflight', () => {
  test('may be reused by the browser, so a repeated request costs one round trip', async () => {
    const res = await request(app)
      .options(`${API_PREFIX}/healthz`)
      .set('Origin', 'https://app.example.com')
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'traceparent')
      .expect(200)

    expect(res.headers['access-control-max-age']).toBe('7200')
  })
})
