import type { FastifyInstance } from 'fastify'
import { AppError, problemResponses } from '../problem.js'

interface EchoBody {
  name: string
  qty?: number
  meta?: { note?: string }
}

// meta existe para dar um caminho ANINHADO ao teste de validação: erro de tipo em
// meta.note produz instancePath /meta/note, exercitando a derivação de errors[].field.
const ECHO_BODY_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1 },
    qty: { type: 'integer', minimum: 1 },
    meta: {
      type: 'object',
      properties: {
        note: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  required: ['name'],
  additionalProperties: false,
}

const ECHO_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    qty: { type: 'integer' },
    meta: {
      type: 'object',
      properties: {
        note: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  required: ['name'],
  additionalProperties: false,
}

// Rotas habilitadas só fora de produção: exercitam os caminhos de erro (500 e 422)
// pela pipeline real — parser, validação, serialização e error handler — sem
// depender de rota de negócio.
export function registerTestRoutes(app: FastifyInstance): void {
  app.get(
    '/_test/boom',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
            required: ['ok'],
            additionalProperties: false,
          },
          ...problemResponses('4xx', '5xx'),
        },
      },
    },
    async () => {
      throw new Error('simulated internal failure: this message must never reach the client')
    },
  )

  app.post<{ Body: EchoBody }>(
    '/_test/echo',
    {
      schema: {
        body: ECHO_BODY_SCHEMA,
        response: {
          200: ECHO_RESPONSE_SCHEMA,
          ...problemResponses('4xx', '5xx'),
        },
      },
    },
    async (request) => request.body,
  )

  app.get(
    '/_test/app-error',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
            required: ['ok'],
            additionalProperties: false,
          },
          ...problemResponses('4xx', '5xx'),
        },
      },
    },
    async () => {
      throw new AppError(
        409,
        'Conflict',
        'simulated business conflict',
        'https://casecellshop.dev/problems/conflict',
      )
    },
  )

  app.get(
    '/_test/boom-string',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
            required: ['ok'],
            additionalProperties: false,
          },
          ...problemResponses('4xx', '5xx'),
        },
      },
    },
    async () => {
      // Lança valor não-Error de propósito: o error handler não pode quebrar com isso.
      throw 'boom-string-thrown'
    },
  )
}
